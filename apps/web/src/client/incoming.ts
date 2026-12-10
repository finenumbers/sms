import {
  formatPhoneDisplay,
  normalizePhone,
  type ClientIncomingMessageDto,
  type PaginatedResponse,
} from '@finenumbers/shared';
import { apiRequest, buildQuery } from '../lib/api';
import { createAutoRefresh } from '../lib/auto-refresh';
import {
  escapeHtml,
  formatDateTime,
  openDialog,
  renderCarrierCell,
  renderDateTimeCell,
  renderPrimaryPhoneCell,
  renderStatusBadge,
} from '../lib/dom';
import type { ClientAppContext } from './main';

export function mountIncoming(container: HTMLElement, ctx: ClientAppContext): () => void {
  const numbers = ctx.me.numbers;
  let page = 1;
  const limit = 25;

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
        <label class="fn-field" style="flex:1 1 240px;max-width:380px">
          <span>Поиск (отправитель или текст)</span>
          <input type="search" id="inc-search" placeholder="Номер или фрагмент текста…" />
        </label>
        <button type="button" class="fn-btn-dark" id="inc-apply-btn">Применить</button>
      </div>

      <div class="fn-table-wrap">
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

      <div class="fn-pagination" id="incoming-pagination" hidden>
        <span id="incoming-page-info"></span>
        <div class="fn-actions-row">
          <button type="button" class="outline fn-btn-sm" id="inc-prev">← Назад</button>
          <button type="button" class="outline fn-btn-sm" id="inc-next">Вперёд →</button>
        </div>
      </div>
    </article>
  `;

  const fromInput = container.querySelector<HTMLInputElement>('#inc-from')!;
  const toInput = container.querySelector<HTMLInputElement>('#inc-to')!;
  const receiverSelect = container.querySelector<HTMLSelectElement>('#inc-receiver')!;
  const searchInput = container.querySelector<HTMLInputElement>('#inc-search')!;
  const applyBtn = container.querySelector<HTMLButtonElement>('#inc-apply-btn')!;
  const refreshBtn = container.querySelector<HTMLButtonElement>('#incoming-refresh-btn')!;
  const tbody = container.querySelector<HTMLElement>('#incoming-tbody')!;
  const pagination = container.querySelector<HTMLElement>('#incoming-pagination')!;
  const pageInfo = container.querySelector<HTMLElement>('#incoming-page-info')!;
  const prevBtn = container.querySelector<HTMLButtonElement>('#inc-prev')!;
  const nextBtn = container.querySelector<HTMLButtonElement>('#inc-next')!;

  let appliedFilters = {
    from: '',
    to: '',
    receiver: '',
    search: '',
  };
  let latestItems: ClientIncomingMessageDto[] = [];
  let lastSignature = '';
  let requestSeq = 0;

  const syncFiltersFromInputs = () => {
    appliedFilters = {
      from: fromInput.value,
      to: toInput.value,
      receiver: receiverSelect.value,
      search: searchInput.value.trim(),
    };
  };

  const loadData = async (isBackground = false) => {
    const seq = ++requestSeq;
    try {
      const qs = buildQuery({
        ...appliedFilters,
        page,
        limit,
      });
      const res = await apiRequest<PaginatedResponse<ClientIncomingMessageDto>>(
        `/api/client/incoming${qs}`,
      );
      if (seq !== requestSeq) return;

      latestItems = res.items;
      const nextSignature = JSON.stringify({
        total: res.total,
        page: res.page,
        items: res.items.map((m) => [m.id, m.receivedAt, m.pdu, m.senderOperator, m.senderGar]),
      });

      if (nextSignature === lastSignature && lastSignature !== '') {
        return;
      }
      lastSignature = nextSignature;

      if (res.items.length === 0) {
        tbody.innerHTML = `<tr><td colspan="7" class="fn-empty-state">Входящих SMS за выбранный период нет</td></tr>`;
        pagination.hidden = true;
        return;
      }

      tbody.innerHTML = res.items
        .map(
          (msg) => `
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
        )
        .join('');

      tbody.querySelectorAll<HTMLElement>('[data-inc-id]').forEach((el) => {
        el.addEventListener('click', () => {
          const id = Number(el.dataset.incId);
          const found = latestItems.find((item) => item.id === id);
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
      });

      const totalPages = Math.max(1, Math.ceil(res.total / res.limit));
      pagination.hidden = res.total <= res.limit && page === 1;
      pageInfo.textContent = `Показано ${res.items.length} из ${res.total} · Стр. ${res.page} / ${totalPages}`;
      prevBtn.disabled = res.page <= 1;
      nextBtn.disabled = res.page >= totalPages;
    } catch (err) {
      if (!isBackground && lastSignature === '') {
        tbody.innerHTML = `<tr><td colspan="7" class="fn-empty-state">Не удалось загрузить входящие SMS</td></tr>`;
      }
      console.error(err);
      if (isBackground) throw err;
    }
  };

  const poller = createAutoRefresh({
    task: (isBackground) => loadData(isBackground),
    fastIntervalMs: 10_000,
    idleIntervalMs: 10_000,
  });

  applyBtn.addEventListener('click', () => {
    syncFiltersFromInputs();
    page = 1;
    lastSignature = '';
    void loadData(false).then(() => poller.reschedule());
  });
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      syncFiltersFromInputs();
      page = 1;
      lastSignature = '';
      void loadData(false).then(() => poller.reschedule());
    }
  });
  refreshBtn.addEventListener('click', () => {
    void loadData(false).then(() => poller.reschedule());
  });
  prevBtn.addEventListener('click', () => {
    if (page > 1) {
      page -= 1;
      lastSignature = '';
      void loadData(false).then(() => poller.reschedule());
    }
  });
  nextBtn.addEventListener('click', () => {
    page += 1;
    lastSignature = '';
    void loadData(false).then(() => poller.reschedule());
  });

  void loadData(false).then(() => poller.start(false));

  return () => {
    poller.stop();
  };
}
