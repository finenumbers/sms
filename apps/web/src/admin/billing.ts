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
  escapeHtml,
  formatSignedKopeks,
  renderDateTimeCell,
  showToast,
  txTypeLabel,
} from '../lib/dom';
import type { AdminAppContext } from './main';

export function mountAdminBilling(container: HTMLElement, _ctx: AdminAppContext): () => void {
  let clients: AdminClientDto[] = [];
  let page = 1;
  const limit = 25;
  let totalHeldKopeks = 0;
  let lastSummarySig = '';
  let lastTxSig = '';
  let txReqSeq = 0;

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
          <select id="ba-filter-client" style="width:auto;min-width:200px">
            <option value="">Все клиенты</option>
          </select>
        </div>
      </div>

      <div class="fn-table-wrap">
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

      <div class="fn-pagination" id="admin-ledger-pagination" hidden>
        <span id="admin-ledger-page-info"></span>
        <div class="fn-actions-row">
          <button type="button" class="outline fn-btn-sm" id="al-prev">← Назад</button>
          <button type="button" class="outline fn-btn-sm" id="al-next">Вперёд →</button>
        </div>
      </div>
    </article>
  `;

  const clientSelect = container.querySelector<HTMLSelectElement>('#ba-client')!;
  const filterClientSelect = container.querySelector<HTMLSelectElement>('#ba-filter-client')!;
  const adjustForm = container.querySelector<HTMLFormElement>('#billing-adjust-form')!;
  const submitBtn = container.querySelector<HTMLButtonElement>('#ba-submit')!;
  const refreshBtn = container.querySelector<HTMLButtonElement>('#billing-refresh-btn')!;

  const tbody = container.querySelector<HTMLElement>('#admin-ledger-tbody')!;
  const pagination = container.querySelector<HTMLElement>('#admin-ledger-pagination')!;
  const pageInfo = container.querySelector<HTMLElement>('#admin-ledger-page-info')!;
  const prevBtn = container.querySelector<HTMLButtonElement>('#al-prev')!;
  const nextBtn = container.querySelector<HTMLButtonElement>('#al-next')!;

  const loadSummary = async (isBackground = false): Promise<boolean> => {
    try {
      const s = await apiRequest<AdminBillingSummaryDto>('/api/admin/billing/summary');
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
      console.error(err);
      if (isBackground) throw err;
      return false;
    }
  };

  const loadClients = async () => {
    try {
      const res = await apiRequest<AdminClientDto[] | { items: AdminClientDto[] }>('/api/admin/clients');
      clients = Array.isArray(res) ? res : res.items ?? [];
      const prevClientVal = clientSelect.value;
      const prevFilterVal = filterClientSelect.value;
      const opts = clients
        .map(
          (c) =>
            `<option value="${c.id}">${escapeHtml(c.companyName)} (${escapeHtml(formatKopeks(c.balanceKopeks))})</option>`,
        )
        .join('');
      clientSelect.innerHTML = `<option value="">Выберите клиента…</option>${opts}`;
      filterClientSelect.innerHTML = `<option value="">Все клиенты</option>${opts}`;
      if (prevClientVal) clientSelect.value = prevClientVal;
      if (prevFilterVal) filterClientSelect.value = prevFilterVal;
    } catch (err) {
      console.error(err);
    }
  };

  const loadTransactions = async (isBackground = false): Promise<boolean> => {
    const seq = ++txReqSeq;
    try {
      const res = await apiRequest<PaginatedResponse<AdminLedgerTransactionDto>>(
        `/api/admin/billing/transactions${buildQuery({
          clientId: filterClientSelect.value,
          page,
          limit,
        })}`,
      );
      if (seq !== txReqSeq) return false;

      const nextSig = JSON.stringify({
        total: res.total,
        page: res.page,
        items: res.items.map((tx) => [tx.id, tx.balanceAfterKopeks, tx.heldAfterKopeks]),
      });

      if (nextSig === lastTxSig && lastTxSig !== '') {
        return false;
      }
      lastTxSig = nextSig;

      if (res.items.length === 0) {
        tbody.innerHTML = `<tr><td colspan="7" class="fn-empty-state">Финансовых операций пока нет</td></tr>`;
        pagination.hidden = true;
        return true;
      }

      tbody.innerHTML = res.items
        .map((tx) => {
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
        })
        .join('');

      const totalPages = Math.max(1, Math.ceil(res.total / res.limit));
      pagination.hidden = res.total <= res.limit && page === 1;
      pageInfo.textContent = `Показано ${res.items.length} из ${res.total} · Стр. ${res.page} / ${totalPages}`;
      prevBtn.disabled = res.page <= 1;
      nextBtn.disabled = res.page >= totalPages;
      return true;
    } catch (err) {
      if (!isBackground && lastTxSig === '') {
        tbody.innerHTML = `<tr><td colspan="7" class="fn-empty-state">Не удалось загрузить журнал</td></tr>`;
      }
      console.error(err);
      if (isBackground) throw err;
      return false;
    }
  };

  const poller = createAutoRefresh({
    task: async (isBackground) => {
      const [summaryChanged, txChanged] = await Promise.all([
        loadSummary(isBackground),
        loadTransactions(isBackground),
      ]);
      if (isBackground && (summaryChanged || txChanged)) {
        void loadClients();
      }
    },
    fastIntervalMs: 5_000,
    idleIntervalMs: 12_000,
    isHot: () => totalHeldKopeks > 0,
  });

  adjustForm.addEventListener('submit', async (e) => {
    e.preventDefault();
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

    submitBtn.disabled = true;
    try {
      await apiRequest('/api/admin/billing/adjust', {
        method: 'POST',
        body: { clientId, txType, amountKopeks, comment },
      });
      showToast('Финансовая операция проведена', 'success');
      adjustForm.reset();
      lastSummarySig = '';
      lastTxSig = '';
      await Promise.all([loadSummary(false), loadClients(), loadTransactions(false)]);
      poller.reschedule();
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : 'Ошибка проведения операции', 'danger');
    } finally {
      submitBtn.disabled = false;
    }
  });

  filterClientSelect.addEventListener('change', () => {
    page = 1;
    lastTxSig = '';
    void loadTransactions(false).then(() => poller.reschedule());
  });
  refreshBtn.addEventListener('click', () => {
    lastSummarySig = '';
    lastTxSig = '';
    void Promise.all([loadSummary(false), loadClients(), loadTransactions(false)]).then(() =>
      poller.reschedule(),
    );
  });
  prevBtn.addEventListener('click', () => {
    if (page > 1) {
      page -= 1;
      lastTxSig = '';
      void loadTransactions(false).then(() => poller.reschedule());
    }
  });
  nextBtn.addEventListener('click', () => {
    page += 1;
    lastTxSig = '';
    void loadTransactions(false).then(() => poller.reschedule());
  });

  void Promise.all([loadSummary(false), loadClients(), loadTransactions(false)]).then(() =>
    poller.start(false),
  );

  return () => {
    poller.stop();
  };
}
