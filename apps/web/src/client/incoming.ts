import {
  formatPhoneDisplay,
  normalizePhone,
  type ClientIncomingMessageDto,
  type PaginatedResponse,
} from '@finenumbers/shared';
import { apiRequest, ApiError, buildQuery } from '../lib/api';
import { createAutoRefresh } from '../lib/auto-refresh';
import {
  escapeHtml,
  formatDateTime,
  localDateInputToIsoBound,
  openDialog,
  renderCarrierCell,
  renderDateTimeCell,
  renderPrimaryPhoneCell,
  renderStatusBadge,
  showToast,
} from '../lib/dom';
import { createCursorInfiniteTable } from '../lib/infinite-list';
import type { ClientAppContext } from './main';

export function mountIncoming(container: HTMLElement, ctx: ClientAppContext): () => void {
  const numbers = ctx.me.numbers;

  container.innerHTML = `
    <div class="fn-page-header">
      <div>
        <h1 class="fn-page-title">Входящие SMS</h1>
        <p class="fn-page-subtitle">Входящие сообщения на ваши назначенные номера (тарификация 0,00 ₽)</p>
      </div>
      <button type="button" class="outline fn-btn-sm" id="incoming-refresh-btn">Обновить</button>
    </div>

    <article class="card">
      <div class="fn-filter-bar">
        <label class="fn-field">
          <span>С даты</span>
          <input type="date" id="inc-from" />
        </label>
        <label class="fn-field">
          <span>По дату</span>
          <input type="date" id="inc-to" />
        </label>
        <label class="fn-field">
          <span>На номер</span>
          <select id="inc-receiver">
            <option value="">Все номера</option>
            ${numbers
              .map(
                (n) => `<option value="${escapeHtml(n.phoneNumber)}">${escapeHtml(formatPhoneDisplay(n.phoneNumber))}</option>`,
              )
              .join('')}
          </select>
        </label>
        <label class="fn-field fn-field--search">
          <span>Поиск (отправитель или текст)</span>
          <input type="search" id="inc-search" placeholder="Номер или фрагмент текста…" />
        </label>
        <button type="button" class="fn-btn-dark" id="inc-apply-btn">Применить</button>
      </div>

      <div class="fn-table-wrap" id="incoming-table-wrap">
        <table class="fn-table fn-table--fit">
          <thead>
            <tr>
              <th>Время</th>
              <th>Отправитель</th>
              <th>Оператор связи</th>
              <th>Получатель</th>
              <th>PDU / Финансы</th>
              <th>Статус</th>
              <th class="fn-col-text">Текст</th>
            </tr>
          </thead>
          <tbody id="incoming-tbody">
            <tr><td colspan="7" class="fn-loading-state">Загрузка входящих SMS…</td></tr>
          </tbody>
        </table>
      </div>
    </article>
  `;

  const fromInput = container.querySelector<HTMLInputElement>('#inc-from')!;
  const toInput = container.querySelector<HTMLInputElement>('#inc-to')!;
  const receiverSelect = container.querySelector<HTMLSelectElement>('#inc-receiver')!;
  const searchInput = container.querySelector<HTMLInputElement>('#inc-search')!;
  const applyBtn = container.querySelector<HTMLButtonElement>('#inc-apply-btn')!;
  const refreshBtn = container.querySelector<HTMLButtonElement>('#incoming-refresh-btn')!;
  const tableWrap = container.querySelector<HTMLElement>('#incoming-table-wrap')!;
  const tbody = container.querySelector<HTMLElement>('#incoming-tbody')!;

  let appliedFilters = {
    from: '',
    to: '',
    receiver: '',
    search: '',
  };

  const syncFiltersFromInputs = () => {
    appliedFilters = {
      from: localDateInputToIsoBound(fromInput.value, false) ?? '',
      to: localDateInputToIsoBound(toInput.value, true) ?? '',
      receiver: receiverSelect.value,
      search: searchInput.value.trim(),
    };
  };

  const incomingTable = createCursorInfiniteTable<ClientIncomingMessageDto>({
    tbody,
    tableWrap,
    colSpan: 7,
    pageSize: 30,
    emptyText: 'Входящих SMS за выбранный период нет',
    errorText: 'Не удалось загрузить входящие SMS',
    loadingText: 'Загрузка входящих SMS…',
    getId: (m) => String(m.id),
    getItemSignature: (m) => [m.id, m.receivedAt, m.pdu, m.senderOperator, m.senderGar],
    fetchPage: ({ cursor, limit }) =>
      apiRequest<PaginatedResponse<ClientIncomingMessageDto>>(
        `/api/client/incoming${buildQuery({
          ...appliedFilters,
          limit,
          cursor: cursor ?? undefined,
        })}`,
      ),
    renderRow: (msg) => `
      <tr>
        <td class="tabular">${renderDateTimeCell(msg.receivedAt)}</td>
        <td class="tabular fn-phone-primary">${renderPrimaryPhoneCell(msg.senderNumber, 'incoming')}</td>
        <td class="fn-col-carrier">${renderCarrierCell(msg.senderOperator, msg.senderGar, {
          direction: normalizePhone(msg.senderNumber).direction,
        })}</td>
        <td class="tabular" style="white-space:nowrap">${escapeHtml(formatPhoneDisplay(msg.receiverNumber))}</td>
        <td class="tabular fn-col-finance">
          <div>${msg.pdu} PDU</div>
          <div class="fn-money-muted">0,00 ₽</div>
        </td>
        <td>${renderStatusBadge('received')}</td>
        <td class="fn-col-text">
          <div class="fn-text-cell">
            <div class="fn-text-preview fn-text-clickable" data-inc-id="${msg.id}" title="Показать полный текст">${escapeHtml(msg.text)}</div>
          </div>
        </td>
      </tr>
    `,
  });

  tbody.addEventListener('click', (e) => {
    const target = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-inc-id]');
    if (!target) return;
    const id = Number(target.dataset.incId);
    const found = incomingTable.getItems().find((item) => item.id === id);
    if (!found) return;
    const senderDir = normalizePhone(found.senderNumber).direction;
    openDialog(
      'client-dialog',
      `Входящее SMS от ${formatPhoneDisplay(found.senderNumber)}`,
      `
        <div class="fn-form-stack">
          <div class="fn-actions-row">
            <span><strong>Отправитель:</strong> ${escapeHtml(formatPhoneDisplay(found.senderNumber))}</span>
            <span><strong>Получатель:</strong> ${escapeHtml(formatPhoneDisplay(found.receiverNumber))}</span>
          </div>
          ${
            found.senderOperator || senderDir === 'intl'
              ? `<div><div class="fn-field-hint" style="margin-bottom:2px">Оператор связи</div>${renderCarrierCell(found.senderOperator, found.senderGar, { direction: senderDir })}</div>`
              : ''
          }
          <pre class="fn-pre-box">${escapeHtml(found.text)}</pre>
          <div class="fn-field-hint">Получено: ${escapeHtml(formatDateTime(found.receivedAt))}</div>
        </div>
      `,
    );
  });

  const poller = createAutoRefresh({
    task: async (isBackground) => {
      await incomingTable.refresh(isBackground);
    },
    fastIntervalMs: 10_000,
    idleIntervalMs: 10_000,
  });

  const applyAndReload = () => {
    syncFiltersFromInputs();
    void incomingTable
      .reset({ showLoading: true })
      .catch((err) => {
        showToast(err instanceof ApiError ? err.message : 'Не удалось загрузить входящие SMS', 'danger');
      })
      .then(() => poller.reschedule());
  };

  applyBtn.addEventListener('click', applyAndReload);
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') applyAndReload();
  });
  refreshBtn.addEventListener('click', () => {
    void incomingTable
      .reset({ showLoading: false })
      .catch((err) => {
        showToast(err instanceof ApiError ? err.message : 'Не удалось обновить входящие SMS', 'danger');
      })
      .then(() => poller.reschedule());
  });

  void incomingTable
    .reset({ showLoading: true })
    .catch(() => {})
    .then(() => poller.start(false));

  return () => {
    poller.stop();
    incomingTable.destroy();
  };
}
