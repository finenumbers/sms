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
import { apiRequest, ApiError, buildQuery } from '../lib/api';
import { createAutoRefresh } from '../lib/auto-refresh';
import {
  escapeHtml,
  formatDateTime,
  formatSignedKopeks,
  localDateInputToIsoBound,
  openDialog,
  renderBillingBadge,
  renderCarrierCell,
  renderDateTimeCell,
  renderPrimaryPhoneCell,
  renderStatusBadge,
  showToast,
  txTypeLabel,
  updateSelectOptionsSafely,
} from '../lib/dom';
import { createCursorInfiniteTable } from '../lib/infinite-list';
import type { ClientAppContext } from './main';

export function mountDetails(container: HTMLElement, ctx: ClientAppContext): () => void {
  const numbers = ctx.me.numbers;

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
                <option value="sending">Отправка</option>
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

          <div id="det-export-limit-warning" class="fn-alert" data-variant="warning" style="margin-bottom:12px" hidden></div>

          <div class="fn-table-wrap" id="det-sms-wrap">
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
            <label class="fn-field fn-field--search">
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

          <div id="det-inc-export-limit-warning" class="fn-alert" data-variant="warning" style="margin-bottom:12px" hidden></div>

          <div class="fn-table-wrap" id="det-inc-wrap">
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

          <div class="fn-table-wrap" id="det-ledger-wrap">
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

  let activeTab: 'outgoing' | 'incoming' | 'ledger' = 'outgoing';
  let incomingBootstrapped = false;
  let ledgerBootstrapped = false;

  const activateTab = (which: 'outgoing' | 'incoming' | 'ledger') => {
    const changed = activeTab !== which;
    activeTab = which;
    tabOutgoing.setAttribute('aria-selected', String(which === 'outgoing'));
    tabIncoming.setAttribute('aria-selected', String(which === 'incoming'));
    tabLedger.setAttribute('aria-selected', String(which === 'ledger'));
    panelOutgoing.hidden = which !== 'outgoing';
    panelIncoming.hidden = which !== 'incoming';
    panelLedger.hidden = which !== 'ledger';
    if (!changed) return;
    if (which === 'incoming' && !incomingBootstrapped) {
      incomingBootstrapped = true;
      void incomingTable
        .reset({ showLoading: true })
        .catch(() => {})
        .then(() => incomingPoller.start(false));
    }
    if (which === 'ledger' && !ledgerBootstrapped) {
      ledgerBootstrapped = true;
      void ledgerTable
        .reset({ showLoading: true })
        .catch(() => {})
        .then(() => ledgerPoller.start(false));
    }
  };
  tabOutgoing.addEventListener('click', () => activateTab('outgoing'));
  tabIncoming.addEventListener('click', () => activateTab('incoming'));
  tabLedger.addEventListener('click', () => activateTab('ledger'));
  container.querySelector('#details-tabs')?.addEventListener('ot-tab-change', (e) => {
    const detail = (e as CustomEvent<{ index?: number }>).detail;
    if (detail?.index === 0) activateTab('outgoing');
    else if (detail?.index === 1) activateTab('incoming');
    else if (detail?.index === 2) activateTab('ledger');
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
  const exportLimitWarning = container.querySelector<HTMLElement>('#det-export-limit-warning')!;

  const smsWrap = container.querySelector<HTMLElement>('#det-sms-wrap')!;
  const smsTbody = container.querySelector<HTMLElement>('#det-sms-tbody')!;

  // Incoming elements
  const incFromInput = container.querySelector<HTMLInputElement>('#det-inc-from')!;
  const incToInput = container.querySelector<HTMLInputElement>('#det-inc-to')!;
  const incReceiverSelect = container.querySelector<HTMLSelectElement>('#det-inc-receiver')!;
  const incSearchInput = container.querySelector<HTMLInputElement>('#det-inc-search')!;
  const incApplyBtn = container.querySelector<HTMLButtonElement>('#det-inc-apply')!;
  const incResetBtn = container.querySelector<HTMLButtonElement>('#det-inc-reset')!;
  const incExportXlsxLink = container.querySelector<HTMLAnchorElement>('#det-inc-export-xlsx')!;
  const incExportCsvLink = container.querySelector<HTMLAnchorElement>('#det-inc-export-csv')!;
  const incExportLimitWarning = container.querySelector<HTMLElement>('#det-inc-export-limit-warning')!;

  const incWrap = container.querySelector<HTMLElement>('#det-inc-wrap')!;
  const incTbody = container.querySelector<HTMLElement>('#det-inc-tbody')!;

  // Ledger elements
  const ledgerWrap = container.querySelector<HTMLElement>('#det-ledger-wrap')!;
  const ledgerTbody = container.querySelector<HTMLElement>('#det-ledger-tbody')!;
  const ledgerRefresh = container.querySelector<HTMLButtonElement>('#ledger-refresh')!;

  let appliedOutgoingFilters = {
    from: '',
    to: '',
    sender: '',
    recipient: '',
    status: '',
    campaignId: '',
  };

  let appliedIncomingFilters = {
    from: '',
    to: '',
    receiver: '',
    search: '',
  };

  let openDialogOutgoingId: string | null = null;
  let openDialogOutgoingSig = '';

  const dialogEl = document.getElementById('client-dialog') as HTMLDialogElement | null;
  const onDialogClose = () => {
    openDialogOutgoingId = null;
    openDialogOutgoingSig = '';
  };
  dialogEl?.addEventListener('close', onDialogClose);

  const computeOutgoingModalSig = (found: ClientOutgoingMessageDto): string =>
    JSON.stringify([
      found.id,
      found.status,
      found.billingStatus,
      found.actualPdu,
      found.estimatedPdu,
      found.heldKopeks,
      found.chargedKopeks,
      found.errorMessage,
      found.deliveredAt,
      found.recipientOperator,
      found.recipientGar,
    ]);

  const readOutgoingFiltersFromInputs = () => ({
    from: localDateInputToIsoBound(fromInput.value, false) ?? '',
    to: localDateInputToIsoBound(toInput.value, true) ?? '',
    sender: senderSelect.value,
    recipient: recipientInput.value.trim(),
    status: statusSelect.value,
    campaignId: campaignSelect.value,
  });

  const readIncomingFiltersFromInputs = () => ({
    from: localDateInputToIsoBound(incFromInput.value, false) ?? '',
    to: localDateInputToIsoBound(incToInput.value, true) ?? '',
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
    openDialogOutgoingSig = computeOutgoingModalSig(found);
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
    openDialogOutgoingSig = '';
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
      const opts = res.items
        .map((c) => `<option value="${c.id}">#${c.id} — ${escapeHtml(c.name)}</option>`)
        .join('');
      updateSelectOptionsSafely(
        campaignSelect,
        `<option value="">Все (одиночные и рассылки)</option>${opts}`,
      );
    } catch {
      // Non-fatal
    }
  };

  const EXPORT_MAX_ROWS = 10_000;
  const syncExportLimitWarning = (el: HTMLElement, total: number) => {
    if (total > EXPORT_MAX_ROWS) {
      el.hidden = false;
      el.textContent = `Найдено ${total.toLocaleString('ru-RU')} записей. В файл экспорта (XLSX/CSV) попадают первые ${EXPORT_MAX_ROWS.toLocaleString('ru-RU')} записей — сузьте период дат или фильтры для полной выгрузки.`;
    } else {
      el.hidden = true;
      el.textContent = '';
    }
  };

  const outgoingTable = createCursorInfiniteTable<ClientOutgoingMessageDto>({
    tbody: smsTbody,
    tableWrap: smsWrap,
    colSpan: 7,
    pageSize: 30,
    visibilityEl: panelOutgoing,
    emptyText: 'Исходящих SMS не найдено',
    errorText: 'Ошибка загрузки исходящих SMS',
    loadingText: 'Загрузка исходящих SMS…',
    getId: (m) => m.id,
    getItemSignature: (m) => [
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
    ],
    fetchPage: ({ cursor, limit }) => {
      updateOutgoingExportLinks();
      return apiRequest<PaginatedResponse<ClientOutgoingMessageDto>>(
        `/api/client/outgoing${buildQuery({
          ...appliedOutgoingFilters,
          limit,
          cursor: cursor ?? undefined,
        })}`,
      );
    },
    renderRow: (msg) => {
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
    },
    onAfterRender: (items) => {
      syncExportLimitWarning(exportLimitWarning, outgoingTable.getTotal());
      if (openDialogOutgoingId && dialogEl?.open) {
        const updatedOpen = items.find((i) => i.id === openDialogOutgoingId);
        if (updatedOpen && computeOutgoingModalSig(updatedOpen) !== openDialogOutgoingSig) {
          renderOutgoingModal(updatedOpen);
        }
      }
    },
    onDataChanged: (_items, isBackground) => {
      if (isBackground) {
        void ctx.refreshBalance();
      }
    },
  });

  smsTbody.addEventListener('click', (e) => {
    const target = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-det-msg]');
    if (!target) return;
    const found = outgoingTable.getItems().find((i) => i.id === target.dataset.detMsg);
    if (!found) return;
    openDialogOutgoingId = found.id;
    renderOutgoingModal(found);
  });

  const incomingTable = createCursorInfiniteTable<ClientIncomingMessageDto>({
    tbody: incTbody,
    tableWrap: incWrap,
    colSpan: 7,
    pageSize: 30,
    visibilityEl: panelIncoming,
    emptyText: 'Входящих SMS за выбранный период нет',
    errorText: 'Ошибка загрузки входящих SMS',
    loadingText: 'Загрузка входящих SMS…',
    getId: (m) => String(m.id),
    getItemSignature: (m) => [m.id, m.receivedAt, m.pdu, m.senderOperator, m.senderGar],
    fetchPage: ({ cursor, limit }) => {
      updateIncomingExportLinks();
      return apiRequest<PaginatedResponse<ClientIncomingMessageDto>>(
        `/api/client/incoming${buildQuery({
          ...appliedIncomingFilters,
          limit,
          cursor: cursor ?? undefined,
        })}`,
      );
    },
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
            <div class="fn-text-preview fn-text-clickable" data-det-inc-id="${msg.id}" title="Показать полный текст">${escapeHtml(msg.text)}</div>
          </div>
        </td>
      </tr>
    `,
    onAfterRender: () => {
      syncExportLimitWarning(incExportLimitWarning, incomingTable.getTotal());
    },
  });

  incTbody.addEventListener('click', (e) => {
    const target = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-det-inc-id]');
    if (!target) return;
    const id = Number(target.dataset.detIncId);
    const found = incomingTable.getItems().find((item) => item.id === id);
    if (!found) return;
    renderIncomingModal(found);
  });

  const ledgerTable = createCursorInfiniteTable<ClientLedgerTransactionDto>({
    tbody: ledgerTbody,
    tableWrap: ledgerWrap,
    colSpan: 6,
    pageSize: 30,
    visibilityEl: panelLedger,
    emptyText: 'Операций по балансу пока нет',
    errorText: 'Ошибка загрузки операций',
    loadingText: 'Загрузка операций…',
    getId: (tx) => String(tx.id),
    getItemSignature: (tx) => [tx.id, tx.balanceAfterKopeks, tx.heldAfterKopeks],
    fetchPage: ({ cursor, limit }) =>
      apiRequest<PaginatedResponse<ClientLedgerTransactionDto>>(
        `/api/client/ledger${buildQuery({ limit, cursor: cursor ?? undefined })}`,
      ),
    renderRow: (tx) => {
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
    },
    onDataChanged: (_items, isBackground) => {
      if (isBackground) {
        void ctx.refreshBalance();
      }
    },
  });

  const outgoingPoller = createAutoRefresh({
    task: async (isBackground) => {
      await outgoingTable.refresh(isBackground);
    },
    fastIntervalMs: 4_000,
    idleIntervalMs: 12_000,
    watchVisibilityEl: panelOutgoing,
    isHot: () =>
      outgoingTable
        .getLiveItems()
        .some(
          (m) =>
            m.billingStatus === 'held' ||
            m.status === 'queued' ||
            m.status === 'sending' ||
            m.status === 'sent',
        ),
  });

  const incomingPoller = createAutoRefresh({
    task: async (isBackground) => {
      await incomingTable.refresh(isBackground);
    },
    fastIntervalMs: 10_000,
    idleIntervalMs: 10_000,
    watchVisibilityEl: panelIncoming,
  });

  const ledgerPoller = createAutoRefresh({
    task: async (isBackground) => {
      await ledgerTable.refresh(isBackground);
    },
    fastIntervalMs: 5_000,
    idleIntervalMs: 12_000,
    watchVisibilityEl: panelLedger,
    isHot: () => ctx.me.client.heldKopeks > 0,
  });

  // Outgoing events
  const applyOutgoing = () => {
    appliedOutgoingFilters = readOutgoingFiltersFromInputs();
    void outgoingTable
      .reset({ showLoading: true })
      .catch((err) => {
        showToast(err instanceof ApiError ? err.message : 'Ошибка загрузки исходящих SMS', 'danger');
      })
      .then(() => outgoingPoller.reschedule());
  };
  applyBtn.addEventListener('click', applyOutgoing);
  recipientInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') applyOutgoing();
  });
  resetBtn.addEventListener('click', () => {
    fromInput.value = '';
    toInput.value = '';
    senderSelect.value = '';
    recipientInput.value = '';
    statusSelect.value = '';
    campaignSelect.value = '';
    applyOutgoing();
  });

  // Incoming events
  const applyIncoming = () => {
    appliedIncomingFilters = readIncomingFiltersFromInputs();
    void incomingTable
      .reset({ showLoading: true })
      .catch((err) => {
        showToast(err instanceof ApiError ? err.message : 'Ошибка загрузки входящих SMS', 'danger');
      })
      .then(() => incomingPoller.reschedule());
  };
  incApplyBtn.addEventListener('click', applyIncoming);
  incSearchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') applyIncoming();
  });
  incResetBtn.addEventListener('click', () => {
    incFromInput.value = '';
    incToInput.value = '';
    incReceiverSelect.value = '';
    incSearchInput.value = '';
    applyIncoming();
  });

  // Ledger events
  ledgerRefresh.addEventListener('click', () => {
    void ledgerTable
      .reset({ showLoading: false })
      .catch((err) => {
        showToast(err instanceof ApiError ? err.message : 'Ошибка обновления операций', 'danger');
      })
      .then(() => ledgerPoller.reschedule());
    void ctx.refreshBalance();
  });

  void loadCampaignOptions();
  void outgoingTable
    .reset({ showLoading: true })
    .catch(() => {})
    .then(() => outgoingPoller.start(false));

  return () => {
    outgoingPoller.stop();
    incomingPoller.stop();
    ledgerPoller.stop();
    outgoingTable.destroy();
    incomingTable.destroy();
    ledgerTable.destroy();
    dialogEl?.removeEventListener('close', onDialogClose);
  };
}
