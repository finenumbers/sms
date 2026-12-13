import {
  formatKopeks,
  rubToKopeks,
  type AdminBillingSummaryDto,
  type AdminClientDto,
  type AdminLedgerTransactionDto,
  type PaginatedResponse,
} from '@finenumbers/shared';
import { apiRequest, ApiError, buildQuery } from '../lib/api';
import { createAutoRefresh } from '../lib/auto-refresh';
import {
  bindGuardedSubmit,
  escapeHtml,
  formatSignedKopeks,
  renderDateTimeCell,
  showToast,
  txTypeLabel,
  updateSelectOptionsSafely,
} from '../lib/dom';
import { createCursorInfiniteTable } from '../lib/infinite-list';
import type { AdminAppContext } from './main';

export function mountAdminBilling(container: HTMLElement, _ctx: AdminAppContext): () => void {
  let clients: AdminClientDto[] = [];
  let totalHeldKopeks = 0;
  let lastSummarySig = '';
  let destroyed = false;
  let summaryReqSeq = 0;
  let clientsReqSeq = 0;

  container.innerHTML = `
    <div class="fn-page-header">
      <div>
        <h1 class="fn-page-title">Биллинг и финансовый журнал</h1>
        <p class="fn-page-subtitle">Сводка по балансам клиентов, ручное пополнение/корректировка и общий ledger</p>
      </div>
      <button type="button" class="outline fn-btn-sm" id="billing-refresh-btn">Обновить</button>
    </div>

    <div class="fn-kpi-grid" id="billing-summary-kpis">
      <div class="fn-kpi-card"><div class="fn-kpi-label">Общий баланс клиентов</div><div class="fn-kpi-value" id="bs-total">—</div></div>
      <div class="fn-kpi-card"><div class="fn-kpi-label">В резерве (Hold)</div><div class="fn-kpi-value" id="bs-held">—</div></div>
      <div class="fn-kpi-card"><div class="fn-kpi-label">Доступно клиентам</div><div class="fn-kpi-value" id="bs-avail">—</div></div>
      <div class="fn-kpi-card is-accent"><div class="fn-kpi-label">Списано сегодня</div><div class="fn-kpi-value" id="bs-today">—</div></div>
      <div class="fn-kpi-card"><div class="fn-kpi-label">Списано за месяц</div><div class="fn-kpi-value" id="bs-month">—</div></div>
      <div class="fn-kpi-card"><div class="fn-kpi-label">Пополнено за месяц</div><div class="fn-kpi-value" id="bs-topups">—</div></div>
    </div>

    <article class="card">
      <div class="fn-card-header">
        <div>
          <h2 class="fn-card-title">Пополнение или корректировка баланса</h2>
          <p class="fn-card-desc">Каждая операция фиксируется в неизменяемом журнале с указанием администратора и комментария</p>
        </div>
      </div>

      <form id="billing-adjust-form" class="fn-form-stack">
        <div class="fn-form-grid-4">
          <label class="fn-field">
            <span>Клиент *</span>
            <select id="ba-client" name="clientId" required>
              <option value="">Загрузка…</option>
            </select>
          </label>
          <label class="fn-field">
            <span>Тип операции *</span>
            <select id="ba-type" name="txType" required>
              <option value="topup">Пополнение (+)</option>
              <option value="adjustment">Корректировка (+ / -)</option>
            </select>
          </label>
          <label class="fn-field">
            <span>Сумма (₽) *</span>
            <input type="text" id="ba-amount" name="amountRub" required placeholder="1000 или -150" />
          </label>
          <label class="fn-field">
            <span>Комментарий *</span>
            <input type="text" id="ba-comment" name="comment" required placeholder="Оплата по счёту №…" />
          </label>
        </div>
        <div class="fn-actions-row">
          <button type="submit" class="fn-btn-yellow" id="ba-submit">Провести операцию</button>
        </div>
      </form>
    </article>

    <article class="card">
      <div class="fn-card-header">
        <div>
          <h2 class="fn-card-title">Общий журнал операций (Ledger)</h2>
        </div>
        <div class="fn-actions-row">
          <select id="ba-filter-client" class="fn-inline-filter-select">
            <option value="">Все клиенты</option>
          </select>
        </div>
      </div>

      <div class="fn-table-wrap" id="admin-ledger-wrap">
        <table class="fn-table fn-table--fit">
          <thead>
            <tr>
              <th>Время</th>
              <th>Клиент</th>
              <th>Операция</th>
              <th>Сумма</th>
              <th>Баланс после</th>
              <th>Резерв после</th>
              <th class="fn-col-stretch">Комментарий / Админ</th>
            </tr>
          </thead>
          <tbody id="admin-ledger-tbody">
            <tr><td colspan="7" class="fn-loading-state">Загрузка операций…</td></tr>
          </tbody>
        </table>
      </div>
    </article>
  `;

  const clientSelect = container.querySelector<HTMLSelectElement>('#ba-client')!;
  const filterClientSelect = container.querySelector<HTMLSelectElement>('#ba-filter-client')!;
  const adjustForm = container.querySelector<HTMLFormElement>('#billing-adjust-form')!;
  const refreshBtn = container.querySelector<HTMLButtonElement>('#billing-refresh-btn')!;

  const tableWrap = container.querySelector<HTMLElement>('#admin-ledger-wrap')!;
  const tbody = container.querySelector<HTMLElement>('#admin-ledger-tbody')!;

  const loadSummary = async (isBackground = false): Promise<boolean> => {
    if (destroyed) return false;
    const seq = ++summaryReqSeq;
    try {
      const s = await apiRequest<AdminBillingSummaryDto>('/api/admin/billing/summary');
      if (destroyed || seq !== summaryReqSeq) return false;
      totalHeldKopeks = s.totalHeldKopeks;
      const nextSig = JSON.stringify(s);
      if (nextSig === lastSummarySig && lastSummarySig !== '') {
        return false;
      }
      lastSummarySig = nextSig;
      const set = (id: string, val: number) => {
        const el = container.querySelector<HTMLElement>(`#${id}`);
        if (el) el.textContent = formatKopeks(val);
      };
      set('bs-total', s.totalBalanceKopeks);
      set('bs-held', s.totalHeldKopeks);
      set('bs-avail', s.totalAvailableKopeks);
      set('bs-today', s.capturedTodayKopeks);
      set('bs-month', s.capturedMonthKopeks);
      set('bs-topups', s.topupsMonthKopeks);
      return true;
    } catch (err) {
      if (destroyed || seq !== summaryReqSeq) return false;
      console.error(err);
      if (isBackground) throw err;
      return false;
    }
  };

  const loadClients = async () => {
    if (destroyed) return;
    const seq = ++clientsReqSeq;
    try {
      const res = await apiRequest<AdminClientDto[] | { items: AdminClientDto[] }>('/api/admin/clients');
      if (destroyed || seq !== clientsReqSeq) return;
      clients = Array.isArray(res) ? res : res.items ?? [];
      const opts = clients
        .map(
          (c) =>
            `<option value="${c.id}">${escapeHtml(c.companyName)} (${escapeHtml(formatKopeks(c.balanceKopeks))})</option>`,
        )
        .join('');
      updateSelectOptionsSafely(clientSelect, `<option value="">Выберите клиента…</option>${opts}`);
      updateSelectOptionsSafely(filterClientSelect, `<option value="">Все клиенты</option>${opts}`);
    } catch (err) {
      if (destroyed || seq !== clientsReqSeq) return;
      console.error(err);
    }
  };

  const ledgerTable = createCursorInfiniteTable<AdminLedgerTransactionDto>({
    tbody,
    tableWrap,
    colSpan: 7,
    pageSize: 30,
    emptyText: 'Финансовых операций пока нет',
    errorText: 'Не удалось загрузить журнал',
    loadingText: 'Загрузка операций…',
    getId: (tx) => String(tx.id),
    getItemSignature: (tx) => [tx.id, tx.balanceAfterKopeks, tx.heldAfterKopeks],
    fetchPage: ({ cursor, limit }) =>
      apiRequest<PaginatedResponse<AdminLedgerTransactionDto>>(
        `/api/admin/billing/transactions${buildQuery({
          clientId: filterClientSelect.value,
          limit,
          cursor: cursor ?? undefined,
        })}`,
      ),
    renderRow: (tx) => {
      const isPos = tx.txType === 'topup' || (tx.txType === 'adjustment' && tx.amountKopeks > 0);
      const isNeg = tx.txType === 'capture' || (tx.txType === 'adjustment' && tx.amountKopeks < 0);
      const cls = isPos ? 'fn-money-pos' : isNeg ? 'fn-money-neg' : 'fn-money-neutral';
      return `
        <tr>
          <td class="tabular">${renderDateTimeCell(tx.createdAt)}</td>
          <td style="font-weight:500">${escapeHtml(tx.clientCompanyName)}</td>
          <td>${escapeHtml(txTypeLabel(tx.txType))}</td>
          <td class="${cls}" style="white-space:nowrap">${escapeHtml(formatSignedKopeks(tx.amountKopeks))}</td>
          <td class="tabular">${escapeHtml(formatKopeks(tx.balanceAfterKopeks))}</td>
          <td class="tabular">${escapeHtml(formatKopeks(tx.heldAfterKopeks))}</td>
          <td class="fn-col-stretch">
            <div>${escapeHtml(tx.comment || '—')}</div>
            ${
              tx.createdByAdminName
                ? `<div class="fn-field-hint">Админ: ${escapeHtml(tx.createdByAdminName)}</div>`
                : ''
            }
          </td>
        </tr>
      `;
    },
  });

  const poller = createAutoRefresh({
    task: async (isBackground) => {
      const [summaryChanged, txChanged] = await Promise.all([
        loadSummary(isBackground),
        ledgerTable.refresh(isBackground),
      ]);
      if (isBackground && (summaryChanged || txChanged)) {
        void loadClients();
      }
    },
    fastIntervalMs: 5_000,
    idleIntervalMs: 12_000,
    isHot: () => totalHeldKopeks > 0,
  });

  bindGuardedSubmit(
    adjustForm,
    async () => {
      const fd = new FormData(adjustForm);
      const clientId = Number(fd.get('clientId'));
      const txType = String(fd.get('txType')) as 'topup' | 'adjustment';
      const comment = String(fd.get('comment') ?? '').trim();

      if (!clientId) {
        showToast('Выберите клиента', 'warning');
        return;
      }
      let amountKopeks = 0;
      try {
        amountKopeks = rubToKopeks(String(fd.get('amountRub') ?? '').trim());
      } catch {
        showToast('Некорректная сумма', 'danger');
        return;
      }
      if (txType === 'topup' && amountKopeks <= 0) {
        showToast('Сумма пополнения должна быть положительной', 'danger');
        return;
      }
      if (amountKopeks === 0) {
        showToast('Сумма операции не может быть 0', 'danger');
        return;
      }

      try {
        await apiRequest('/api/admin/billing/adjust', {
          method: 'POST',
          body: { clientId, txType, amountKopeks, comment },
        });
        showToast('Финансовая операция проведена', 'success');
        if (destroyed) return;
        adjustForm.reset();
        lastSummarySig = '';
        await Promise.all([
          loadSummary(false).catch(() => {}),
          loadClients().catch(() => {}),
          ledgerTable.reset({ showLoading: false }).catch(() => {}),
        ]);
        if (!destroyed) {
          poller.reschedule();
        }
      } catch (err) {
        showToast(err instanceof ApiError ? err.message : 'Ошибка проведения операции', 'danger');
      }
    },
    'Проведение…',
  );

  filterClientSelect.addEventListener('change', () => {
    void ledgerTable
      .reset({ showLoading: true })
      .catch((err) => {
        showToast(err instanceof ApiError ? err.message : 'Не удалось загрузить журнал', 'danger');
      })
      .then(() => poller.reschedule());
  });
  refreshBtn.addEventListener('click', () => {
    lastSummarySig = '';
    void Promise.all([
      loadSummary(false),
      loadClients(),
      ledgerTable.reset({ showLoading: false }).catch((err) => {
        showToast(err instanceof ApiError ? err.message : 'Не удалось обновить журнал', 'danger');
      }),
    ]).then(() => poller.reschedule());
  });

  void Promise.all([
    loadSummary(false),
    loadClients(),
    ledgerTable.reset({ showLoading: true }).catch(() => {}),
  ]).then(() => {
    if (!destroyed) {
      poller.start(false);
    }
  });

  return () => {
    destroyed = true;
    summaryReqSeq += 1;
    clientsReqSeq += 1;
    poller.stop();
    ledgerTable.destroy();
  };
}
