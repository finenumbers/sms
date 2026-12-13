import '../styles/finenumbers.css';
import '@knadh/oat/oat.min.js';
import {
  formatKopeks,
  type ClientBalanceResponse,
  type ClientMeResponse,
} from '@finenumbers/shared';
import { ApiError, apiRequest, setAuthRedirectPath, setCsrfToken } from '../lib/api';
import { createAutoRefresh, type AutoRefreshController } from '../lib/auto-refresh';
import {
  closeDialog,
  formatDateTime,
  showToast,
  wireDialogClose,
  wireMobileSidebarToggle,
} from '../lib/dom';
import { initWindowScrollHelpers } from '../lib/infinite-list';
import { mountOutgoingSingle } from './outgoing-single';
import { mountOutgoingBulk } from './outgoing-bulk';
import { mountIncoming } from './incoming';
import { mountDetails } from './details';

export interface ClientAppContext {
  me: ClientMeResponse;
  updateBalanceUI: (balance: ClientBalanceResponse) => void;
  refreshBalance: () => Promise<ClientBalanceResponse | null>;
}

type ClientSection = 'outgoing' | 'incoming' | 'details';

let currentMe: ClientMeResponse | null = null;
let currentCleanup: (() => void) | null = null;
let balanceAutoRefresh: AutoRefreshController | null = null;

setAuthRedirectPath('/login');

function updateBalanceUI(balance: ClientBalanceResponse): void {
  const prevBalance = currentMe?.client.balanceKopeks;
  const prevHeld = currentMe?.client.heldKopeks ?? 0;
  const prevAvailable = currentMe?.client.availableKopeks;
  const balanceChanged =
    prevBalance !== balance.balanceKopeks ||
    prevHeld !== balance.heldKopeks ||
    prevAvailable !== balance.availableKopeks;

  if (currentMe) {
    currentMe.client.balanceKopeks = balance.balanceKopeks;
    currentMe.client.heldKopeks = balance.heldKopeks;
    currentMe.client.availableKopeks = balance.availableKopeks;
  }

  const balanceEl = document.getElementById('top-balance');
  const heldEl = document.getElementById('top-held');

  if (balanceEl) {
    balanceEl.textContent = `Баланс: ${formatKopeks(balance.balanceKopeks)}`;
    balanceEl.title = `Доступно для отправки: ${formatKopeks(balance.availableKopeks)}`;
  }

  if (heldEl) {
    if (balance.heldKopeks > 0) {
      heldEl.hidden = false;
      heldEl.textContent = `В резерве: ${formatKopeks(balance.heldKopeks)}`;
      heldEl.title = `Доступно: ${formatKopeks(balance.availableKopeks)}`;
    } else {
      heldEl.hidden = true;
      heldEl.textContent = '';
    }
  }

  if ((prevHeld === 0) !== (balance.heldKopeks === 0)) {
    balanceAutoRefresh?.reschedule();
  }

  if (balanceChanged) {
    window.dispatchEvent(new CustomEvent('fn:balance-updated', { detail: balance }));
  }
}

async function refreshBalance(options?: {
  rethrow?: boolean;
}): Promise<ClientBalanceResponse | null> {
  try {
    const balance = await apiRequest<ClientBalanceResponse>('/api/client/balance');
    // Guard against stale tab if an impersonating admin switched to another client in another tab
    if (balance.clientId !== undefined && currentMe && balance.clientId !== currentMe.client.id) {
      window.location.reload();
      return null;
    }
    updateBalanceUI(balance);
    return balance;
  } catch (err) {
    if (options?.rethrow) throw err;
    return null;
  }
}

function getSectionFromHash(): ClientSection {
  const raw = window.location.hash.replace(/^#/, '').split('?')[0];
  if (raw === 'incoming') return 'incoming';
  if (raw === 'details') return 'details';
  return 'outgoing';
}

function setActiveNav(section: ClientSection): void {
  document.querySelectorAll<HTMLAnchorElement>('[data-nav]').forEach((link) => {
    if (link.dataset.nav === section) {
      link.setAttribute('aria-current', 'page');
    } else {
      link.removeAttribute('aria-current');
    }
  });
  document.body.classList.remove('fn-sidebar-open');
}

function mountOutgoingSection(root: HTMLElement, ctx: ClientAppContext): () => void {
  root.innerHTML = `
    <div class="fn-page-header">
      <div>
        <h1 class="fn-page-title">Исходящие SMS</h1>
        <p class="fn-page-subtitle">Отправка одиночных сообщений и массовых персонализированных XLSX-рассылок</p>
      </div>
    </div>

    <ot-tabs id="outgoing-tabs">
      <div role="tablist" aria-label="Режим отправки SMS">
        <button role="tab" type="button" id="tab-single" aria-selected="true" aria-controls="panel-single">
          Одиночное SMS
        </button>
        <button role="tab" type="button" id="tab-bulk" aria-selected="false" aria-controls="panel-bulk">
          Групповая рассылка
        </button>
      </div>
      <div role="tabpanel" id="panel-single" aria-labelledby="tab-single"></div>
      <div role="tabpanel" id="panel-bulk" aria-labelledby="tab-bulk" hidden></div>
    </ot-tabs>
  `;

  const panelSingle = root.querySelector<HTMLElement>('#panel-single')!;
  const panelBulk = root.querySelector<HTMLElement>('#panel-bulk')!;
  const tabSingle = root.querySelector<HTMLButtonElement>('#tab-single')!;
  const tabBulk = root.querySelector<HTMLButtonElement>('#tab-bulk')!;

  // Ensure accessible tab switching works even if custom element upgrades asynchronously
  const selectTab = (which: 'single' | 'bulk') => {
    const isSingle = which === 'single';
    tabSingle.setAttribute('aria-selected', String(isSingle));
    tabBulk.setAttribute('aria-selected', String(!isSingle));
    panelSingle.hidden = !isSingle;
    panelBulk.hidden = isSingle;
  };
  tabSingle.addEventListener('click', () => selectTab('single'));
  tabBulk.addEventListener('click', () => selectTab('bulk'));

  const cleanupSingle = mountOutgoingSingle(panelSingle, ctx);
  const cleanupBulk = mountOutgoingBulk(panelBulk, ctx);

  return () => {
    cleanupSingle();
    cleanupBulk();
  };
}

function renderRoute(): void {
  if (!currentMe) return;
  const root = document.getElementById('client-root');
  if (!root) return;

  closeDialog('client-dialog');

  if (currentCleanup) {
    currentCleanup();
    currentCleanup = null;
  }

  const section = getSectionFromHash();
  setActiveNav(section);

  const ctx: ClientAppContext = {
    me: currentMe,
    updateBalanceUI,
    refreshBalance,
  };

  if (section === 'outgoing') {
    currentCleanup = mountOutgoingSection(root, ctx);
  } else if (section === 'incoming') {
    currentCleanup = mountIncoming(root, ctx);
  } else {
    currentCleanup = mountDetails(root, ctx);
  }
}

async function bootstrap(): Promise<void> {
  wireDialogClose('client-dialog');
  wireMobileSidebarToggle();
  initWindowScrollHelpers();

  try {
    const me = await apiRequest<ClientMeResponse>('/api/auth/me');
    currentMe = me;
    setCsrfToken(me.csrfToken);

    const companyEl = document.getElementById('top-company');
    const userEl = document.getElementById('top-user');
    const versionEl = document.getElementById('app-version');
    const logoutBtn = document.getElementById('logout-btn');
    const impBanner = document.getElementById('impersonation-banner');
    const impText = document.getElementById('impersonation-banner-text');
    const impExitBtn = document.getElementById('impersonation-exit-btn');

    if (companyEl) companyEl.textContent = me.client.companyName;
    if (userEl) userEl.textContent = me.user.fullName || me.user.email;
    if (versionEl) versionEl.textContent = `Версия ${me.appVersion || '1.0.0'}`;

    const isImpersonating = Boolean(me.impersonation);
    if (isImpersonating && me.impersonation) {
      setAuthRedirectPath('/admin#clients');
      if (impBanner) impBanner.hidden = false;
      if (impText) {
        impText.textContent = `Режим администратора (${me.impersonation.adminFullName}) · Кабинет «${me.client.companyName}» · Доступ до ${formatDateTime(me.impersonation.expiresAt)}`;
      }
      if (logoutBtn) {
        logoutBtn.textContent = 'Админ-панель';
      }
    }

    updateBalanceUI({
      clientId: me.client.id,
      balanceKopeks: me.client.balanceKopeks,
      heldKopeks: me.client.heldKopeks,
      availableKopeks: me.client.availableKopeks,
    });

    const handleLogout = async () => {
      try {
        await apiRequest('/api/auth/logout', { method: 'POST', redirectOn401: false });
      } catch {
        // Ignore logout network errors
      }
      window.location.href = isImpersonating ? '/admin#clients' : '/login';
    };

    logoutBtn?.addEventListener('click', () => void handleLogout());
    impExitBtn?.addEventListener('click', () => void handleLogout());

    window.addEventListener('hashchange', renderRoute);
    renderRoute();

    balanceAutoRefresh?.stop();
    balanceAutoRefresh = createAutoRefresh({
      task: async () => {
        await refreshBalance({ rethrow: true });
      },
      fastIntervalMs: 5_000,
      idleIntervalMs: 15_000,
      isHot: () => (currentMe?.client.heldKopeks ?? 0) > 0,
    });
    balanceAutoRefresh.start(false);
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      return;
    }
    const root = document.getElementById('client-root');
    if (root) {
      root.innerHTML = `<div class="fn-alert" data-variant="danger">Не удалось загрузить данные кабинета. Попробуйте обновить страницу.</div>`;
    }
    showToast('Ошибка загрузки сессии', 'danger');
    console.error(err);
  }
}

void bootstrap();
