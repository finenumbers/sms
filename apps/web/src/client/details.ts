import {
  formatKopeks,
  formatPhoneDisplay,
  normalizePhone,
  type ClientCampaignDto,
  type ClientIncomingMessageDto,
  type ClientLedgerTransactionDto,
  type ClientOutgoingMessageDto,
  type PaginatedResponse,
} from '@finenumbers/shared';
import { apiRequest, buildQuery } from '../lib/api';
import { createAutoRefresh } from '../lib/auto-refresh';
import {
  escapeHtml,
  formatDateTime,
  formatSignedKopeks,
  openDialog,
  renderBillingBadge,
  renderCarrierCell,
  renderDateTimeCell,
  renderPrimaryPhoneCell,
  renderStatusBadge,
  txTypeLabel,
} from '../lib/dom';
import type { ClientAppContext } from './main';

export function mountDetails(container: HTMLElement, ctx: ClientAppContext): () => void {
  const numbers = ctx.me.numbers;
  let outgoingPage = 1;
  let incomingPage = 1;
  let ledgerPage = 1;
  const limit = 25;

  const numberOptionsHtml = numbers
    .map(
      (n) =>
        `<option value="${escapeHtml(n.phoneNumber)}">${escapeHtml(formatPhoneDisplay(n.phoneNumber))}</option>`,
    )
    .join('');

  container.innerHTML = `
    <div class="fn-page-header">
      <div>
        <h1 class="fn-page-title">Детализация</h1>
        <p class="fn-page-subtitle">История исходящих и входящих SMS, а также выписка движения средств по балансу</p>
      </div>
    </div>

    <ot-tabs id="details-tabs">
      <div role="tablist" aria-label="Разделы детализации">
        <button role="tab" type="button" id="tab-outgoing" aria-selected="true" aria-controls="panel-outgoing">
          Исходящие SMS
        </button>
        <button role="tab" type="button" id="tab-incoming" aria-selected="false" aria-controls="panel-incoming">
          Входящие SMS
        </button>
        <button role="tab" type="button" id="tab-ledger" aria-selected="false" aria-controls="panel-ledger">
          Движение средств
        </button>
      </div>

      <div role="tabpanel" id="panel-outgoing" aria-labelledby="tab-outgoing">
        <article class="card">
          <div class="fn-filter-bar">
            <label class="fn-field">
              <span>С даты</span>
              <input type="date" id="det-from" />
            </label>
            <label class="fn-field">
              <span>По дату</span>
              <input type="date" id="det-to" />
            </label>
            <label class="fn-field">
              <span>Отправитель</span>
              <select id="det-sender">
                <option value="">Все номера</option>
                ${numberOptionsHtml}
              </select>
            </label>
            <label class="fn-field">
              <span>Получатель</span>
              <input type="search" id="det-recipient" placeholder="+7 (999)…" />
            </label>
            <label class="fn-field">
              <span>Статус</span>
              <select id="det-status">
                <option value="">Все статусы</option>
                <option value="queued">В очереди</option>
                <option value="sent">Отправлено</option>
                <option value="delivered">Доставлено</option>
                <option value="failed">Ошибка</option>
                <option value="expired">Истёк срок</option>
              </select>
            </label>
            <label class="fn-field">
              <span>Рассылка</span>
              <select id="det-campaign">
                <option value="">Все (одиночные и рассылки)</option>
              </select>
            </label>
          </div>

          <div class="fn-actions-row" style="margin-bottom:14px;justify-content:space-between">
            <div class="fn-actions-row">
              <button type="button" class="fn-btn-dark fn-btn-sm" id="det-apply">Применить фильтры</button>
              <button type="button" class="outline fn-btn-sm" id="det-reset">Сбросить</button>
            </div>
            <div class="fn-actions-row">
              <a href="/api/client/details/export?format=xlsx" class="fn-btn fn-btn-yellow fn-btn-sm" id="det-export-xlsx">
                Экспорт XLSX
              </a>
              <a href="/api/client/details/export?format=csv" class="fn-btn fn-btn-outline fn-btn-sm" id="det-export-csv">
                Экспорт CSV
              </a>
            </div>
          </div>

          <div class="fn-table-wrap">
            <table class="fn-table fn-table--fit">
              <thead>
                <tr>
                  <th>Время</th>
                  <th>Отправитель</th>
                  <th>Получатель</th>
                  <th>Оператор связи</th>
                  <th>PDU / Финансы</th>
                  <th>Статус</th>
                  <th class="fn-col-text">Текст</th>
                </tr>
              </thead>
              <tbody id="det-sms-tbody">
                <tr><td colspan="7" class="fn-loading-state">Загрузка исходящих SMS…</td></tr>
              </tbody>
            </table>
          </div>

          <div class="fn-pagination" id="det-sms-pagination" hidden>
            <span id="det-sms-page-info"></span>
            <div class="fn-actions-row">
              <button type="button" class="outline fn-btn-sm" id="det-sms-prev">← Назад</button>
              <button type="button" class="outline fn-btn-sm" id="det-sms-next">Вперёд →</button>
            </div>
          </div>
        </article>
      </div>

      <div role="tabpanel" id="panel-incoming" aria-labelledby="tab-incoming" hidden>
        <article class="card">
          <div class="fn-filter-bar">
            <label class="fn-field">
              <span>С даты</span>
              <input type="date" id="det-inc-from" />
            </label>
            <label class="fn-field">
              <span>По дату</span>
              <input type="date" id="det-inc-to" />
            </label>
            <label class="fn-field">
              <span>На номер</span>
              <select id="det-inc-receiver">
                <option value="">Все номера</option>
                ${numberOptionsHtml}
              </select>
            </label>
            <label class="fn-field" style="flex:1 1 240px;max-width:380px">
              <span>Поиск (отправитель или текст)</span>
              <input type="search" id="det-inc-search" placeholder="Номер или фрагмент текста…" />
            </label>
          </div>

          <div class="fn-actions-row" style="margin-bottom:14px;justify-content:space-between">
            <div class="fn-actions-row">
              <button type="button" class="fn-btn-dark fn-btn-sm" id="det-inc-apply">Применить фильтры</button>
              <button type="button" class="outline fn-btn-sm" id="det-inc-reset">Сбросить</button>
            </div>
            <div class="fn-actions-row">
              <a href="/api/client/details/incoming/export?format=xlsx" class="fn-btn fn-btn-yellow fn-btn-sm" id="det-inc-export-xlsx">
                Экспорт XLSX
              </a>
              <a href="/api/client/details/incoming/export?format=csv" class="fn-btn fn-btn-outline fn-btn-sm" id="det-inc-export-csv">
                Экспорт CSV
              </a>
            </div>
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
              <tbody id="det-inc-tbody">
                <tr><td colspan="7" class="fn-loading-state">Загрузка входящих SMS…</td></tr>
              </tbody>
            </table>
          </div>

          <div class="fn-pagination" id="det-inc-pagination" hidden>
            <span id="det-inc-page-info"></span>
            <div class="fn-actions-row">
              <button type="button" class="outline fn-btn-sm" id="det-inc-prev">← Назад</button>
              <button type="button" class="outline fn-btn-sm" id="det-inc-next">Вперёд →</button>
            </div>
          </div>
        </article>
      </div>

      <div role="tabpanel" id="panel-ledger" aria-labelledby="tab-ledger" hidden>
        <article class="card">
          <div class="fn-card-header">
            <div>
              <h2 class="fn-card-title">Движение средств</h2>
              <p class="fn-card-desc">Неизменяемый журнал пополнений, резервирований, списаний и возвратов</p>
            </div>
            <button type="button" class="outline fn-btn-sm" id="ledger-refresh">Обновить</button>
          </div>

          <div class="fn-table-wrap">
            <table class="fn-table fn-table--compact fn-table--fit">
              <thead>
                <tr>
                  <th>Время</th>
                  <th>Операция</th>
                  <th>Сумма</th>
                  <th>Баланс после</th>
                  <th>Резерв после</th>
                  <th class="fn-col-stretch">Комментарий</th>
                </tr>
              </thead>
              <tbody id="det-ledger-tbody">
                <tr><td colspan="6" class="fn-loading-state">Загрузка операций…</td></tr>
              </tbody>
            </table>
          </div>

          <div class="fn-pagination" id="det-ledger-pagination" hidden>
            <span id="det-ledger-page-info"></span>
            <div class="fn-actions-row">
              <button type="button" class="outline fn-btn-sm" id="det-ledger-prev">← Назад</button>
              <button type="button" class="outline fn-btn-sm" id="det-ledger-next">Вперёд →</button>
            </div>
          </div>
        </article>
      </div>
    </ot-tabs>
  `;

  const tabOutgoing = container.querySelector<HTMLButtonElement>('#tab-outgoing')!;
  const tabIncoming = container.querySelector<HTMLButtonElement>('#tab-incoming')!;
  const tabLedger = container.querySelector<HTMLButtonElement>('#tab-ledger')!;
  const panelOutgoing = container.querySelector<HTMLElement>('#panel-outgoing')!;
  const panelIncoming = container.querySelector<HTMLElement>('#panel-incoming')!;
  const panelLedger = container.querySelector<HTMLElement>('#panel-ledger')!;

  const selectTab = (which: 'outgoing' | 'incoming' | 'ledger') => {
    tabOutgoing.setAttribute('aria-selected', String(which === 'outgoing'));
    tabIncoming.setAttribute('aria-selected', String(which === 'incoming'));
    tabLedger.setAttribute('aria-selected', String(which === 'ledger'));
    panelOutgoing.hidden = which !== 'outgoing';
    panelIncoming.hidden = which !== 'incoming';
    panelLedger.hidden = which !== 'ledger';
    if (which === 'incoming' && lastIncomingSig === '') {
      void incomingPoller.triggerNow(false);
    }
    if (which === 'ledger' && lastLedgerSig === '') {
      void ledgerPoller.triggerNow(false);
    }
  };
  tabOutgoing.addEventListener('click', () => selectTab('outgoing'));
  tabIncoming.addEventListener('click', () => selectTab('incoming'));
  tabLedger.addEventListener('click', () => selectTab('ledger'));
  container.querySelector('#details-tabs')?.addEventListener('ot-tab-change', (e) => {
    const detail = (e as CustomEvent<{ index?: number }>).detail;
    if (detail?.index === 1 && lastIncomingSig === '') {
      void incomingPoller.triggerNow(false);
    }
    if (detail?.index === 2 && lastLedgerSig === '') {
      void ledgerPoller.triggerNow(false);
    }
  });

  // Outgoing elements
  const fromInput = container.querySelector<HTMLInputElement>('#det-from')!;
  const toInput = container.querySelector<HTMLInputElement>('#det-to')!;
  const senderSelect = container.querySelector<HTMLSelectElement>('#det-sender')!;
  const recipientInput = container.querySelector<HTMLInputElement>('#det-recipient')!;
  const statusSelect = container.querySelector<HTMLSelectElement>('#det-status')!;
  const campaignSelect = container.querySelector<HTMLSelectElement>('#det-campaign')!;
  const applyBtn = container.querySelector<HTMLButtonElement>('#det-apply')!;
  const resetBtn = container.querySelector<HTMLButtonElement>('#det-reset')!;
  const exportXlsxLink = container.querySelector<HTMLAnchorElement>('#det-export-xlsx')!;
  const exportCsvLink = container.querySelector<HTMLAnchorElement>('#det-export-csv')!;

  const smsTbody = container.querySelector<HTMLElement>('#det-sms-tbody')!;
  const smsPagination = container.querySelector<HTMLElement>('#det-sms-pagination')!;
  const smsPageInfo = container.querySelector<HTMLElement>('#det-sms-page-info')!;
  const smsPrev = container.querySelector<HTMLButtonElement>('#det-sms-prev')!;
  const smsNext = container.querySelector<HTMLButtonElement>('#det-sms-next')!;

  // Incoming elements
  const incFromInput = container.querySelector<HTMLInputElement>('#det-inc-from')!;
  const incToInput = container.querySelector<HTMLInputElement>('#det-inc-to')!;
  const incReceiverSelect = container.querySelector<HTMLSelectElement>('#det-inc-receiver')!;
  const incSearchInput = container.querySelector<HTMLInputElement>('#det-inc-search')!;
  const incApplyBtn = container.querySelector<HTMLButtonElement>('#det-inc-apply')!;
  const incResetBtn = container.querySelector<HTMLButtonElement>('#det-inc-reset')!;
  const incExportXlsxLink = container.querySelector<HTMLAnchorElement>('#det-inc-export-xlsx')!;
  const incExportCsvLink = container.querySelector<HTMLAnchorElement>('#det-inc-export-csv')!;

  const incTbody = container.querySelector<HTMLElement>('#det-inc-tbody')!;
  const incPagination = container.querySelector<HTMLElement>('#det-inc-pagination')!;
  const incPageInfo = container.querySelector<HTMLElement>('#det-inc-page-info')!;
  const incPrev = container.querySelector<HTMLButtonElement>('#det-inc-prev')!;
  const incNext = container.querySelector<HTMLButtonElement>('#det-inc-next')!;

  // Ledger elements
  const ledgerTbody = container.querySelector<HTMLElement>('#det-ledger-tbody')!;
  const ledgerRefresh = container.querySelector<HTMLButtonElement>('#ledger-refresh')!;
  const ledgerPagination = container.querySelector<HTMLElement>('#det-ledger-pagination')!;
  const ledgerPageInfo = container.querySelector<HTMLElement>('#det-ledger-page-info')!;
  const ledgerPrev = container.querySelector<HTMLButtonElement>('#det-ledger-prev')!;
  const ledgerNext = container.querySelector<HTMLButtonElement>('#det-ledger-next')!;

  let appliedOutgoingFilters = {
    from: '',
    to: '',
    sender: '',
    recipient: '',
    status: '',
    campaignId: '',
  };
  let latestOutgoingItems: ClientOutgoingMessageDto[] = [];
  let lastOutgoingSig = '';
  let outgoingReqSeq = 0;

  let appliedIncomingFilters = {
    from: '',
    to: '',
    receiver: '',
    search: '',
  };
  let latestIncomingItems: ClientIncomingMessageDto[] = [];
  let lastIncomingSig = '';
  let incomingReqSeq = 0;

  let lastLedgerSig = '';
  let ledgerReqSeq = 0;
  let openDialogOutgoingId: string | null = null;

  const dialogEl = document.getElementById('client-dialog') as HTMLDialogElement | null;
  const onDialogClose = () => {
    openDialogOutgoingId = null;
  };
  dialogEl?.addEventListener('close', onDialogClose);

  const readOutgoingFiltersFromInputs = () => ({
    from: fromInput.value,
    to: toInput.value,
    sender: senderSelect.value,
    recipient: recipientInput.value.trim(),
    status: statusSelect.value,
    campaignId: campaignSelect.value,
  });

  const readIncomingFiltersFromInputs = () => ({
    from: incFromInput.value,
    to: incToInput.value,
    receiver: incReceiverSelect.value,
    search: incSearchInput.value.trim(),
  });

  const updateOutgoingExportLinks = () => {
    exportXlsxLink.href = `/api/client/details/export${buildQuery({ ...appliedOutgoingFilters, format: 'xlsx' })}`;
    exportCsvLink.href = `/api/client/details/export${buildQuery({ ...appliedOutgoingFilters, format: 'csv' })}`;
  };

  const updateIncomingExportLinks = () => {
    incExportXlsxLink.href = `/api/client/details/incoming/export${buildQuery({ ...appliedIncomingFilters, format: 'xlsx' })}`;
    incExportCsvLink.href = `/api/client/details/incoming/export${buildQuery({ ...appliedIncomingFilters, format: 'csv' })}`;
  };

  const renderOutgoingModal = (found: ClientOutgoingMessageDto) => {
    const typeLabel = found.campaignName ? `Рассылка: ${found.campaignName}` : 'Одиночное SMS';
    openDialog(
      'client-dialog',
      `SMS на номер ${formatPhoneDisplay(found.recipientNumber)}`,
      `
        <div class="fn-form-stack">
          <div class="fn-actions-row">
            <span><strong>От:</strong> ${escapeHtml(formatPhoneDisplay(found.senderNumber))}</span>
            <span><strong>Кому:</strong> ${escapeHtml(formatPhoneDisplay(found.recipientNumber))}</span>
            ${renderStatusBadge(found.status)}
          </div>
          <div class="fn-field-hint"><strong>Тип:</strong> ${escapeHtml(typeLabel)}</div>
          ${
            found.recipientOperator || found.direction === 'intl'
              ? `<div><div class="fn-field-hint" style="margin-bottom:2px">Оператор связи</div>${renderCarrierCell(found.recipientOperator, found.recipientGar, { direction: found.direction })}</div>`
              : ''
          }
          <pre class="fn-pre-box">${escapeHtml(found.text)}</pre>
          <div class="fn-field-hint">
            Создано: ${escapeHtml(formatDateTime(found.createdAt))}
            ${found.deliveredAt ? ` · Доставлено: ${escapeHtml(formatDateTime(found.deliveredAt))}` : ''}
          </div>
          <div class="fn-field-hint">
            Сегментов: ${found.actualPdu ?? found.estimatedPdu} PDU · Тариф: ${escapeHtml(formatKopeks(found.pricePerPduKopeks))}/PDU · ${renderBillingBadge(found.billingStatus, found.heldKopeks, found.chargedKopeks)}
          </div>
          ${
            found.errorMessage
              ? `<div class="fn-alert" data-variant="danger">${escapeHtml(found.errorMessage)}</div>`
              : ''
          }
        </div>
      `,
    );
  };

  const renderIncomingModal = (found: ClientIncomingMessageDto) => {
    openDialogOutgoingId = null;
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
  };

  const loadCampaignOptions = async () => {
    try {
      const res = await apiRequest<PaginatedResponse<ClientCampaignDto>>(
        `/api/client/campaigns${buildQuery({ page: 1, limit: 50 })}`,
      );
      const prevVal = campaignSelect.value;
      const opts = res.items
        .map((c) => `<option value="${c.id}">#${c.id} — ${escapeHtml(c.name)}</option>`)
        .join('');
      campaignSelect.innerHTML = `<option value="">Все (одиночные и рассылки)</option>${opts}`;
      if (prevVal) campaignSelect.value = prevVal;
    } catch {
      // Non-fatal
    }
  };

  const loadOutgoingHistory = async (isBackground = false) => {
    const seq = ++outgoingReqSeq;
    updateOutgoingExportLinks();
    try {
      const res = await apiRequest<PaginatedResponse<ClientOutgoingMessageDto>>(
        `/api/client/outgoing${buildQuery({ ...appliedOutgoingFilters, page: outgoingPage, limit })}`,
      );
      if (seq !== outgoingReqSeq) return;

      latestOutgoingItems = res.items;
      const nextSig = JSON.stringify({
        total: res.total,
        page: res.page,
        items: res.items.map((m) => [
          m.id,
          m.status,
          m.billingStatus,
          m.actualPdu,
          m.estimatedPdu,
          m.heldKopeks,
          m.chargedKopeks,
          m.errorMessage,
          m.deliveredAt,
          m.recipientOperator,
          m.recipientGar,
        ]),
      });

      if (nextSig === lastOutgoingSig && lastOutgoingSig !== '') {
        return;
      }
      const hadPrevious = lastOutgoingSig !== '';
      lastOutgoingSig = nextSig;

      if (res.items.length === 0) {
        smsTbody.innerHTML = `<tr><td colspan="7" class="fn-empty-state">Исходящих SMS не найдено</td></tr>`;
        smsPagination.hidden = true;
        return;
      }

      smsTbody.innerHTML = res.items
        .map((msg) => {
          const pdu = msg.actualPdu ?? msg.estimatedPdu;
          const billingHtml = renderBillingBadge(
            msg.billingStatus,
            msg.heldKopeks,
            msg.chargedKopeks,
          );
          return `
            <tr>
              <td class="tabular">${renderDateTimeCell(msg.createdAt)}</td>
              <td class="tabular" style="white-space:nowrap">${escapeHtml(formatPhoneDisplay(msg.senderNumber))}</td>
              <td class="tabular fn-phone-primary">${renderPrimaryPhoneCell(msg.recipientNumber, 'outgoing')}</td>
              <td class="fn-col-carrier">${renderCarrierCell(msg.recipientOperator, msg.recipientGar, { direction: msg.direction })}</td>
              <td class="tabular fn-col-finance">
                <div>${pdu} PDU</div>
                <div>${billingHtml}</div>
              </td>
              <td>${renderStatusBadge(msg.status)}</td>
              <td class="fn-col-text">
                <div class="fn-text-cell">
                  <div class="fn-text-preview fn-text-clickable" data-det-msg="${escapeHtml(msg.id)}" title="Показать полный текст">${escapeHtml(msg.text)}</div>
                </div>
              </td>
            </tr>
          `;
        })
        .join('');

      smsTbody.querySelectorAll<HTMLElement>('[data-det-msg]').forEach((el) => {
        el.addEventListener('click', () => {
          const found = latestOutgoingItems.find((i) => i.id === el.dataset.detMsg);
          if (!found) return;
          openDialogOutgoingId = found.id;
          renderOutgoingModal(found);
        });
      });

      if (openDialogOutgoingId && dialogEl?.open) {
        const updatedOpen = latestOutgoingItems.find((i) => i.id === openDialogOutgoingId);
        if (updatedOpen) {
          renderOutgoingModal(updatedOpen);
        }
      }

      const totalPages = Math.max(1, Math.ceil(res.total / res.limit));
      smsPagination.hidden = res.total <= res.limit && outgoingPage === 1;
      smsPageInfo.textContent = `Показано ${res.items.length} из ${res.total} · Стр. ${res.page} / ${totalPages}`;
      smsPrev.disabled = res.page <= 1;
      smsNext.disabled = res.page >= totalPages;

      if (isBackground && hadPrevious) {
        void ctx.refreshBalance();
      }
    } catch (err) {
      if (!isBackground && lastOutgoingSig === '') {
        smsTbody.innerHTML = `<tr><td colspan="7" class="fn-empty-state">Ошибка загрузки исходящих SMS</td></tr>`;
      }
      console.error(err);
      if (isBackground) throw err;
    }
  };

  const loadIncomingHistory = async (isBackground = false) => {
    const seq = ++incomingReqSeq;
    updateIncomingExportLinks();
    try {
      const res = await apiRequest<PaginatedResponse<ClientIncomingMessageDto>>(
        `/api/client/incoming${buildQuery({ ...appliedIncomingFilters, page: incomingPage, limit })}`,
      );
      if (seq !== incomingReqSeq) return;

      latestIncomingItems = res.items;
      const nextSig = JSON.stringify({
        total: res.total,
        page: res.page,
        items: res.items.map((m) => [m.id, m.receivedAt, m.pdu, m.senderOperator, m.senderGar]),
      });

      if (nextSig === lastIncomingSig && lastIncomingSig !== '') {
        return;
      }
      lastIncomingSig = nextSig;

      if (res.items.length === 0) {
        incTbody.innerHTML = `<tr><td colspan="7" class="fn-empty-state">Входящих SMS за выбранный период нет</td></tr>`;
        incPagination.hidden = true;
        return;
      }

      incTbody.innerHTML = res.items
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
                  <div class="fn-text-preview fn-text-clickable" data-det-inc-id="${msg.id}" title="Показать полный текст">${escapeHtml(msg.text)}</div>
                </div>
              </td>
            </tr>
          `,
        )
        .join('');

      incTbody.querySelectorAll<HTMLElement>('[data-det-inc-id]').forEach((el) => {
        el.addEventListener('click', () => {
          const id = Number(el.dataset.detIncId);
          const found = latestIncomingItems.find((item) => item.id === id);
          if (!found) return;
          renderIncomingModal(found);
        });
      });

      const totalPages = Math.max(1, Math.ceil(res.total / res.limit));
      incPagination.hidden = res.total <= res.limit && incomingPage === 1;
      incPageInfo.textContent = `Показано ${res.items.length} из ${res.total} · Стр. ${res.page} / ${totalPages}`;
      incPrev.disabled = res.page <= 1;
      incNext.disabled = res.page >= totalPages;
    } catch (err) {
      if (!isBackground && lastIncomingSig === '') {
        incTbody.innerHTML = `<tr><td colspan="7" class="fn-empty-state">Ошибка загрузки входящих SMS</td></tr>`;
      }
      console.error(err);
      if (isBackground) throw err;
    }
  };

  const loadLedger = async (isBackground = false) => {
    const seq = ++ledgerReqSeq;
    try {
      const res = await apiRequest<PaginatedResponse<ClientLedgerTransactionDto>>(
        `/api/client/ledger${buildQuery({ page: ledgerPage, limit })}`,
      );
      if (seq !== ledgerReqSeq) return;

      const nextSig = JSON.stringify({
        total: res.total,
        page: res.page,
        items: res.items.map((tx) => [tx.id, tx.balanceAfterKopeks, tx.heldAfterKopeks]),
      });

      if (nextSig === lastLedgerSig && lastLedgerSig !== '') {
        return;
      }
      const hadPrevious = lastLedgerSig !== '';
      lastLedgerSig = nextSig;

      if (res.items.length === 0) {
        ledgerTbody.innerHTML = `<tr><td colspan="6" class="fn-empty-state">Операций по балансу пока нет</td></tr>`;
        ledgerPagination.hidden = true;
        return;
      }

      ledgerTbody.innerHTML = res.items
        .map((tx) => {
          const isPositive =
            tx.txType === 'topup' || (tx.txType === 'adjustment' && tx.amountKopeks > 0);
          const isCapture =
            tx.txType === 'capture' || (tx.txType === 'adjustment' && tx.amountKopeks < 0);
          const amountClass = isPositive
            ? 'fn-money-pos'
            : isCapture
              ? 'fn-money-neg'
              : 'fn-money-neutral';
          return `
            <tr>
              <td class="tabular">${renderDateTimeCell(tx.createdAt)}</td>
              <td>${escapeHtml(txTypeLabel(tx.txType))}</td>
              <td class="${amountClass}" style="white-space:nowrap">${escapeHtml(formatSignedKopeks(tx.amountKopeks))}</td>
              <td class="tabular">${escapeHtml(formatKopeks(tx.balanceAfterKopeks))}</td>
              <td class="tabular">${escapeHtml(formatKopeks(tx.heldAfterKopeks))}</td>
              <td class="fn-col-stretch">${escapeHtml(tx.comment || '—')}</td>
            </tr>
          `;
        })
        .join('');

      const totalPages = Math.max(1, Math.ceil(res.total / res.limit));
      ledgerPagination.hidden = res.total <= res.limit && ledgerPage === 1;
      ledgerPageInfo.textContent = `Показано ${res.items.length} из ${res.total} · Стр. ${res.page} / ${totalPages}`;
      ledgerPrev.disabled = res.page <= 1;
      ledgerNext.disabled = res.page >= totalPages;

      if (isBackground && hadPrevious) {
        void ctx.refreshBalance();
      }
    } catch (err) {
      if (!isBackground && lastLedgerSig === '') {
        ledgerTbody.innerHTML = `<tr><td colspan="6" class="fn-empty-state">Ошибка загрузки операций</td></tr>`;
      }
      console.error(err);
      if (isBackground) throw err;
    }
  };

  const outgoingPoller = createAutoRefresh({
    task: (isBackground) => loadOutgoingHistory(isBackground),
    fastIntervalMs: 4_000,
    idleIntervalMs: 12_000,
    watchVisibilityEl: panelOutgoing,
    isHot: () =>
      latestOutgoingItems.some(
        (m) =>
          m.billingStatus === 'held' ||
          m.status === 'queued' ||
          m.status === 'sending' ||
          m.status === 'sent',
      ),
  });

  const incomingPoller = createAutoRefresh({
    task: (isBackground) => loadIncomingHistory(isBackground),
    fastIntervalMs: 10_000,
    idleIntervalMs: 10_000,
    watchVisibilityEl: panelIncoming,
  });

  const ledgerPoller = createAutoRefresh({
    task: (isBackground) => loadLedger(isBackground),
    fastIntervalMs: 5_000,
    idleIntervalMs: 12_000,
    watchVisibilityEl: panelLedger,
    isHot: () => ctx.me.client.heldKopeks > 0,
  });

  // Outgoing events
  applyBtn.addEventListener('click', () => {
    appliedOutgoingFilters = readOutgoingFiltersFromInputs();
    outgoingPage = 1;
    lastOutgoingSig = '';
    void loadOutgoingHistory(false).then(() => outgoingPoller.reschedule());
  });
  recipientInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      appliedOutgoingFilters = readOutgoingFiltersFromInputs();
      outgoingPage = 1;
      lastOutgoingSig = '';
      void loadOutgoingHistory(false).then(() => outgoingPoller.reschedule());
    }
  });
  resetBtn.addEventListener('click', () => {
    fromInput.value = '';
    toInput.value = '';
    senderSelect.value = '';
    recipientInput.value = '';
    statusSelect.value = '';
    campaignSelect.value = '';
    appliedOutgoingFilters = readOutgoingFiltersFromInputs();
    outgoingPage = 1;
    lastOutgoingSig = '';
    void loadOutgoingHistory(false).then(() => outgoingPoller.reschedule());
  });
  smsPrev.addEventListener('click', () => {
    if (outgoingPage > 1) {
      outgoingPage -= 1;
      lastOutgoingSig = '';
      void loadOutgoingHistory(false).then(() => outgoingPoller.reschedule());
    }
  });
  smsNext.addEventListener('click', () => {
    outgoingPage += 1;
    lastOutgoingSig = '';
    void loadOutgoingHistory(false).then(() => outgoingPoller.reschedule());
  });

  // Incoming events
  incApplyBtn.addEventListener('click', () => {
    appliedIncomingFilters = readIncomingFiltersFromInputs();
    incomingPage = 1;
    lastIncomingSig = '';
    void loadIncomingHistory(false).then(() => incomingPoller.reschedule());
  });
  incSearchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      appliedIncomingFilters = readIncomingFiltersFromInputs();
      incomingPage = 1;
      lastIncomingSig = '';
      void loadIncomingHistory(false).then(() => incomingPoller.reschedule());
    }
  });
  incResetBtn.addEventListener('click', () => {
    incFromInput.value = '';
    incToInput.value = '';
    incReceiverSelect.value = '';
    incSearchInput.value = '';
    appliedIncomingFilters = readIncomingFiltersFromInputs();
    incomingPage = 1;
    lastIncomingSig = '';
    void loadIncomingHistory(false).then(() => incomingPoller.reschedule());
  });
  incPrev.addEventListener('click', () => {
    if (incomingPage > 1) {
      incomingPage -= 1;
      lastIncomingSig = '';
      void loadIncomingHistory(false).then(() => incomingPoller.reschedule());
    }
  });
  incNext.addEventListener('click', () => {
    incomingPage += 1;
    lastIncomingSig = '';
    void loadIncomingHistory(false).then(() => incomingPoller.reschedule());
  });

  // Ledger events
  ledgerRefresh.addEventListener('click', () => {
    void loadLedger(false).then(() => ledgerPoller.reschedule());
    void ctx.refreshBalance();
  });
  ledgerPrev.addEventListener('click', () => {
    if (ledgerPage > 1) {
      ledgerPage -= 1;
      lastLedgerSig = '';
      void loadLedger(false).then(() => ledgerPoller.reschedule());
    }
  });
  ledgerNext.addEventListener('click', () => {
    ledgerPage += 1;
    lastLedgerSig = '';
    void loadLedger(false).then(() => ledgerPoller.reschedule());
  });

  void loadCampaignOptions();
  void loadOutgoingHistory(false).then(() => outgoingPoller.start(false));
  incomingPoller.start(false);
  ledgerPoller.start(false);

  return () => {
    outgoingPoller.stop();
    incomingPoller.stop();
    ledgerPoller.stop();
    dialogEl?.removeEventListener('close', onDialogClose);
  };
}
