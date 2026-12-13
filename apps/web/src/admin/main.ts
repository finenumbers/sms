import '../styles/finenumbers.css';
import '@knadh/oat/oat.min.js';
import type { AdminMeResponse } from '@finenumbers/shared';
import { ApiError, apiRequest, setAuthRedirectPath, setCsrfToken } from '../lib/api';
import { closeDialog, showToast, wireDialogClose, wireMobileSidebarToggle } from '../lib/dom';
import { initWindowScrollHelpers } from '../lib/infinite-list';
import { mountAdminClients } from './clients';
import { mountAdminTariffs } from './tariffs';
import { mountAdminNumbers } from './numbers';
import { mountAdminBilling } from './billing';
import { mountAdminDetails } from './details';
import { mountAdminSettings } from './settings';

export interface AdminAppContext {
  me: AdminMeResponse;
}

type AdminSection = 'clients' | 'tariffs' | 'numbers' | 'billing' | 'details' | 'settings';

let currentMe: AdminMeResponse | null = null;
let currentCleanup: (() => void) | null = null;

setAuthRedirectPath('/admin/login');

function getSectionFromHash(): AdminSection {
  const raw = window.location.hash.replace(/^#/, '').split('?')[0];
  if (raw === 'tariffs') return 'tariffs';
  if (raw === 'numbers') return 'numbers';
  if (raw === 'billing') return 'billing';
  if (raw === 'details') return 'details';
  if (raw === 'settings') return 'settings';
  return 'clients';
}

function setActiveNav(section: AdminSection): void {
  document.querySelectorAll<HTMLAnchorElement>('[data-nav]').forEach((link) => {
    if (link.dataset.nav === section) {
      link.setAttribute('aria-current', 'page');
    } else {
      link.removeAttribute('aria-current');
    }
  });
  document.body.classList.remove('fn-sidebar-open');
}

function renderRoute(): void {
  if (!currentMe) return;
  const root = document.getElementById('admin-root');
  if (!root) return;

  closeDialog('admin-dialog');

  if (currentCleanup) {
    currentCleanup();
    currentCleanup = null;
  }

  const section = getSectionFromHash();
  setActiveNav(section);

  const ctx: AdminAppContext = {
    me: currentMe,
  };

  if (section === 'clients') {
    currentCleanup = mountAdminClients(root, ctx);
  } else if (section === 'tariffs') {
    currentCleanup = mountAdminTariffs(root, ctx);
  } else if (section === 'numbers') {
    currentCleanup = mountAdminNumbers(root, ctx);
  } else if (section === 'billing') {
    currentCleanup = mountAdminBilling(root, ctx);
  } else if (section === 'details') {
    currentCleanup = mountAdminDetails(root, ctx);
  } else {
    currentCleanup = mountAdminSettings(root, ctx);
  }
}

async function bootstrap(): Promise<void> {
  wireDialogClose('admin-dialog');
  wireMobileSidebarToggle();
  initWindowScrollHelpers();

  try {
    const me = await apiRequest<AdminMeResponse>('/api/admin/auth/me');
    currentMe = me;
    setCsrfToken(me.csrfToken);

    const userEl = document.getElementById('admin-user-name');
    const verEl = document.getElementById('admin-version');
    if (userEl) userEl.textContent = `${me.admin.fullName} (${me.admin.email})`;
    if (verEl) verEl.textContent = `Версия ${me.appVersion || '1.0.0'}`;

    const logoutBtn = document.getElementById('admin-logout-btn');
    logoutBtn?.addEventListener('click', async () => {
      try {
        await apiRequest('/api/admin/auth/logout', { method: 'POST', redirectOn401: false });
      } catch {
        // Ignore
      }
      window.location.href = '/admin/login';
    });

    window.addEventListener('hashchange', renderRoute);
    renderRoute();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      return;
    }
    const root = document.getElementById('admin-root');
    if (root) {
      root.innerHTML = `<div class="fn-alert" data-variant="danger">Ошибка загрузки панели администратора</div>`;
    }
    showToast('Не удалось загрузить сессию администратора', 'danger');
    console.error(err);
  }
}

void bootstrap();
