import {
  formatKopeks,
  formatPhoneDisplay,
  normalizePhone,
  type AdminClientDto,
  type AdminSmsTaskDetailDto,
  type AdminSmsTaskDto,
  type PaginatedResponse,
} from '@finenumbers/shared';
import { apiRequest, ApiError, buildQuery } from '../lib/api';
import { createAutoRefresh, type AutoRefreshController } from '../lib/auto-refresh';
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
import type { AdminAppContext } from './main';

function prettyJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') {
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      return value;
    }
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function eventTypeLabel(eventType: string): string {
  const map: Record<string, string> = {
    queued: 'Поставлено в очередь',
    send_response: 'Ответ API отправки',
    send_error: 'Ошибка API отправки',
    dlr_webhook: 'DLR-вебхук',
    inbound_webhook: 'Входящий вебхук',
    stat_poll: 'Поллинг статистики',
    ttl_expired: 'Истечение TTL резерва',
  };
  return map[eventType] ?? eventType;
}

function sourceLabel(source: string): string {
  const map: Record<string, string> = {
    system: 'Система',
    api_send: 'Runexis POST /sms/send',
    webhook: 'Webhook',
    poll_statistic: 'Runexis GET /sms/statistic',
    ttl_worker: 'TTL Worker',
  };
  return map[source] ?? source;
}

function renderTaskDetailHtml(detail: AdminSmsTaskDetailDto): string {
  const isOutgoing = detail.kind === 'outgoing';
  const dirLabel = isOutgoing ? 'Исходящее SMS (отправка)' : 'Входящее SMS (получение)';

  const undocumentedEvents = detail.procedureEvents.filter(
    (e) => e.extraFields && Object.keys(e.extraFields).length > 0,
  );
  const unparsedWebhooks = detail.relatedWebhooks.filter((w) => !w.parsedOk);

  const summaryItems: Array<[string, string]> = [
    ['Тип процедуры', escapeHtml(dirLabel)],
    ['ID задачи', `<code>${escapeHtml(detail.id)}</code>`],
    [
      'Provider Message ID',
      detail.providerMessageId ? `<code>${escapeHtml(detail.providerMessageId)}</code>` : '—',
    ],
    [
      'Клиент',
      `${escapeHtml(detail.clientCompanyName)} <span class="fn-field-hint">(#${detail.clientId}, ${escapeHtml(detail.clientContactName)})</span>`,
    ],
  ];

  if (isOutgoing) {
    summaryItems.push(
      [
        'Отправитель',
        `<span class="tabular">${escapeHtml(formatPhoneDisplay(detail.senderNumber))}</span> <span class="fn-field-hint">(${escapeHtml(detail.senderNumber)})</span>`,
      ],
      [
        'Получатель',
        `<span class="tabular">${escapeHtml(formatPhoneDisplay(detail.recipientNumber))}</span> <span class="fn-field-hint">(${escapeHtml(detail.recipientNumber)})</span>`,
      ],
      [
        'Оператор связи',
        renderCarrierCell(detail.recipientOperator, detail.recipientGar, {
          direction: detail.direction,
        }),
      ],
    );
  } else {
    summaryItems.push(
      [
        'Отправитель',
        `<span class="tabular">${escapeHtml(formatPhoneDisplay(detail.senderNumber))}</span> <span class="fn-field-hint">(${escapeHtml(detail.senderNumber)})</span>`,
      ],
      [
        'Оператор связи',
        renderCarrierCell(detail.senderOperator, detail.senderGar, {
          direction: normalizePhone(detail.senderNumber).direction,
        }),
      ],
      [
        'Получатель',
        `<span class="tabular">${escapeHtml(formatPhoneDisplay(detail.recipientNumber))}</span> <span class="fn-field-hint">(${escapeHtml(detail.recipientNumber)})</span>`,
      ],
    );
  }

  summaryItems.push(
    ['Статус', renderStatusBadge(detail.status)],
    [
      'Флаги провайдера',
      `sent: <strong>${detail.providerSent === null ? '—' : String(detail.providerSent)}</strong> · delivered: <strong>${detail.providerDelivered === null ? '—' : String(detail.providerDelivered)}</strong>`,
    ],
  );

  if (isOutgoing) {
    summaryItems.push(
      [
        'Рассылка',
        detail.campaignId
          ? `#${detail.campaignId} — ${escapeHtml(detail.campaignName || '')}`
          : 'Одиночное SMS',
      ],
      [
        'Направление / PDU',
        `${detail.direction === 'intl' ? 'Международное' : 'РФ'} · расчёт: ${detail.estimatedPdu ?? '—'} PDU, факт: ${detail.actualPdu ?? '—'} PDU`,
      ],
      [
        'Тариф / Финансы',
        `${detail.pricePerPduKopeks !== null ? `${escapeHtml(formatKopeks(detail.pricePerPduKopeks))}/PDU · ` : ''}${
          detail.billingStatus
            ? renderBillingBadge(detail.billingStatus, detail.heldKopeks, detail.chargedKopeks)
            : '—'
        }`,
      ],
      ['Создано', escapeHtml(formatDateTime(detail.createdAt))],
      ['Отправлено провайдеру', escapeHtml(formatDateTime(detail.sentAt))],
      ['Доставлено', escapeHtml(formatDateTime(detail.deliveredAt))],
      ['Истечение резерва (TTL)', escapeHtml(formatDateTime(detail.expiresAt))],
      ['Обновлено', escapeHtml(formatDateTime(detail.updatedAt))],
    );
  } else {
    summaryItems.push(
      ['Сегментов (PDU)', `${detail.pdu} PDU`],
      ['Получено (провайдер)', escapeHtml(formatDateTime(detail.receivedAt))],
      ['Сохранено в БД', escapeHtml(formatDateTime(detail.createdAt))],
    );
  }

  const errorsHtml =
    detail.clientErrorMessage || detail.providerErrorRaw
      ? `
        <div class="fn-alert" data-variant="danger">
          ${detail.clientErrorMessage ? `<div><strong>Ошибка для клиента:</strong> ${escapeHtml(detail.clientErrorMessage)}</div>` : ''}
          ${detail.providerErrorRaw ? `<div style="margin-top:4px"><strong>Сырая ошибка провайдера:</strong> <code>${escapeHtml(detail.providerErrorRaw)}</code></div>` : ''}
        </div>
      `
      : '';

  const undocumentedSectionHtml =
    undocumentedEvents.length > 0 || unparsedWebhooks.length > 0
      ? `
        <section class="fn-detail-section">
          <h4 class="fn-detail-section-title" style="color:var(--fn-warning)">
            Неразобранные по документации сообщения и дополнительные поля (${undocumentedEvents.length + unparsedWebhooks.length})
          </h4>
          <div class="fn-form-stack" style="gap:10px">
            ${undocumentedEvents
              .map(
                (e) => `
                  <div class="fn-event-card is-warning">
                    <div class="fn-event-head">
                      <strong>${escapeHtml(eventTypeLabel(e.eventType))}</strong>
                      <span class="fn-field-hint">${escapeHtml(sourceLabel(e.source))} · ${escapeHtml(formatDateTime(e.createdAt))}</span>
                    </div>
                    <div class="fn-field-hint" style="margin-bottom:6px">Недокументированные поля в ответе:</div>
                    <pre class="fn-pre-box">${escapeHtml(prettyJson(e.extraFields))}</pre>
                  </div>
                `,
              )
              .join('')}
            ${unparsedWebhooks
              .map(
                (w) => `
                  <div class="fn-event-card is-warning">
                    <div class="fn-event-head">
                      <strong>Неразобранный вебхук #${w.id} (${escapeHtml(w.hookType)} · ${escapeHtml(w.method)})</strong>
                      <span class="fn-field-hint">${escapeHtml(formatDateTime(w.createdAt))}</span>
                    </div>
                    ${w.processingError ? `<div class="fn-field-hint" style="color:var(--fn-danger);margin-bottom:6px">Причина: ${escapeHtml(w.processingError)}</div>` : ''}
                    <pre class="fn-pre-box">${escapeHtml(prettyJson(w.payload))}</pre>
                  </div>
                `,
              )
              .join('')}
          </div>
        </section>
      `
      : `
        <section class="fn-detail-section">
          <h4 class="fn-detail-section-title">Неразобранные сообщения и недокументированные поля</h4>
          <div class="fn-field-hint">Неразобранных сообщений и недокументированных полей, относящихся к этой процедуре, не зафиксировано.</div>
        </section>
      `;

  const eventsHtml =
    detail.procedureEvents.length > 0
      ? detail.procedureEvents
          .map(
            (e) => `
              <div class="fn-event-card">
                <div class="fn-event-head">
                  <div>
                    <strong>${escapeHtml(eventTypeLabel(e.eventType))}</strong>
                    <span class="fn-field-hint"> · ${escapeHtml(sourceLabel(e.source))}</span>
                  </div>
                  <span class="fn-field-hint tabular">${escapeHtml(formatDateTime(e.createdAt))}</span>
                </div>
                ${e.statusSummary ? `<div style="margin-bottom:6px;font-size:13px">${escapeHtml(e.statusSummary)}</div>` : ''}
                ${
                  e.extraFields
                    ? `<div style="margin-bottom:6px"><div class="fn-field-hint" style="color:var(--fn-warning);font-weight:600">Недокументированные поля:</div><pre class="fn-pre-box">${escapeHtml(prettyJson(e.extraFields))}</pre></div>`
                    : ''
                }
                ${
                  e.rawPayload !== null && e.rawPayload !== undefined
                    ? `<details class="fn-details" data-detail-key="event-json-${e.id}" open><summary>Полный JSON события</summary><pre class="fn-pre-box" style="margin-top:8px">${escapeHtml(prettyJson(e.rawPayload))}</pre></details>`
                    : ''
                }
                ${
                  e.rawText
                    ? `<details class="fn-details" data-detail-key="event-raw-${e.id}" style="margin-top:6px"><summary>Сырой текст тела (rawBody)</summary><pre class="fn-pre-box" style="margin-top:8px">${escapeHtml(e.rawText)}</pre></details>`
                    : ''
                }
              </div>
            `,
          )
          .join('')
      : `<div class="fn-field-hint">Записей хронологии нет (сообщение могло быть создано до включения журнала процедур).</div>`;

  const webhooksHtml =
    detail.relatedWebhooks.length > 0
      ? detail.relatedWebhooks
          .map(
            (w) => `
              <div class="fn-event-card ${w.parsedOk ? '' : 'is-warning'}">
                <div class="fn-event-head">
                  <div>
                    <strong>Webhook #${w.id} · ${escapeHtml(w.hookType)} (${escapeHtml(w.method)})</strong>
                    <span class="fn-status" data-variant="${w.parsedOk ? 'success' : 'warning'}" style="margin-left:6px">
                      ${w.parsedOk ? 'Разобран' : 'Не разобран'}
                    </span>
                  </div>
                  <span class="fn-field-hint tabular">${escapeHtml(formatDateTime(w.createdAt))}</span>
                </div>
                ${w.processingError ? `<div class="fn-field-hint" style="color:var(--fn-danger);margin-bottom:6px">${escapeHtml(w.processingError)}</div>` : ''}
                <details class="fn-details" data-detail-key="webhook-${w.id}" ${w.parsedOk ? '' : 'open'}>
                  <summary>Полный payload и заголовки</summary>
                  <pre class="fn-pre-box" style="margin-top:8px">${escapeHtml(prettyJson({ headers: w.headers, payload: w.payload }))}</pre>
                </details>
              </div>
            `,
          )
          .join('')
      : `<div class="fn-field-hint">Связанных вебхуков по этой процедуре нет.</div>`;

  const queueJobsHtml = isOutgoing
    ? `
      <section class="fn-detail-section">
        <h4 class="fn-detail-section-title">Фоновая задача очереди (pg-boss)</h4>
        ${
          detail.queueJobs.length > 0
            ? detail.queueJobs
                .map(
                  (j) => `
                    <div class="fn-event-card">
                      <div class="fn-event-head">
                        <div>
                          <strong>${escapeHtml(j.name)}</strong> · <code>${escapeHtml(j.id)}</code>
                          <span class="fn-status" data-variant="${j.state === 'completed' ? 'success' : j.state === 'failed' ? 'danger' : 'neutral'}" style="margin-left:6px">${escapeHtml(j.state)}</span>
                        </div>
                        <span class="fn-field-hint tabular">Попытки: ${j.retryCount} / ${j.retryLimit}</span>
                      </div>
                      <div class="fn-field-hint" style="margin-bottom:6px">
                        Создана: ${escapeHtml(formatDateTime(j.createdOn))} · Старт: ${escapeHtml(formatDateTime(j.startedOn))} · Завершена: ${escapeHtml(formatDateTime(j.completedOn))}
                      </div>
                      <pre class="fn-pre-box">${escapeHtml(prettyJson({ data: j.data, output: j.output }))}</pre>
                    </div>
                  `,
                )
                .join('')
            : `<div class="fn-field-hint">Записи в очереди pg-boss отсутствуют или уже архивированы.</div>`
        }
      </section>
    `
    : '';

  const ledgerHtml = isOutgoing
    ? `
      <section class="fn-detail-section">
        <h4 class="fn-detail-section-title">Движение средств по этой отправке</h4>
        ${
          detail.ledgerTransactions.length > 0
            ? `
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
                  <tbody>
                    ${detail.ledgerTransactions
                      .map(
                        (tx) => `
                          <tr>
                            <td class="tabular">${renderDateTimeCell(tx.createdAt)}</td>
                            <td>${escapeHtml(txTypeLabel(tx.txType))}</td>
                            <td class="tabular" style="white-space:nowrap">${escapeHtml(formatSignedKopeks(tx.amountKopeks))}</td>
                            <td class="tabular">${escapeHtml(formatKopeks(tx.balanceAfterKopeks))}</td>
                            <td class="tabular">${escapeHtml(formatKopeks(tx.heldAfterKopeks))}</td>
                            <td class="fn-col-stretch">${escapeHtml(tx.comment || '—')}</td>
                          </tr>
                        `,
                      )
                      .join('')}
                  </tbody>
                </table>
              </div>
            `
            : `<div class="fn-field-hint">Финансовых операций по этой отправке не найдено.</div>`
        }
      </section>
    `
    : '';

  return `
    <div class="fn-form-stack" style="gap:16px">
      <div class="fn-detail-grid">
        ${summaryItems
          .map(
            ([label, val]) => `
              <div class="fn-detail-kv">
                <div class="fn-detail-k">${label}</div>
                <div class="fn-detail-v">${val}</div>
              </div>
            `,
          )
          .join('')}
      </div>

      ${errorsHtml}

      <section class="fn-detail-section">
        <h4 class="fn-detail-section-title">Текст сообщения</h4>
        <pre class="fn-pre-box">${escapeHtml(detail.text)}</pre>
      </section>

      ${undocumentedSectionHtml}

      <section class="fn-detail-section">
        <h4 class="fn-detail-section-title">Хронология процедуры и сырые данные провайдера (${detail.procedureEvents.length})</h4>
        <div class="fn-form-stack" style="gap:10px">${eventsHtml}</div>
      </section>

      <section class="fn-detail-section">
        <h4 class="fn-detail-section-title">Связанные вебхуки (${detail.relatedWebhooks.length})</h4>
        <div class="fn-form-stack" style="gap:10px">${webhooksHtml}</div>
      </section>

      ${queueJobsHtml}
      ${ledgerHtml}
    </div>
  `;
}

export function mountAdminDetails(container: HTMLElement, _ctx: AdminAppContext): () => void {
  let activeTab: 'outgoing' | 'incoming' = 'outgoing';

  container.innerHTML = `
    <div class="fn-page-header">
      <div>
        <h1 class="fn-page-title">Детализация</h1>
        <p class="fn-page-subtitle">История исходящих и входящих SMS. Нажмите на строку для просмотра полных технических данных и неразобранных сообщений</p>
      </div>
      <div class="fn-actions-row">
        <button type="button" class="outline fn-btn-sm" id="adm-det-refresh">Обновить</button>
      </div>
    </div>

    <ot-tabs id="admin-details-tabs">
      <div role="tablist" aria-label="Разделы детализации">
        <button role="tab" type="button" id="adm-tab-outgoing" aria-selected="true" aria-controls="adm-panel-outgoing">
          Исходящие SMS
        </button>
        <button role="tab" type="button" id="adm-tab-incoming" aria-selected="false" aria-controls="adm-panel-incoming">
          Входящие SMS
        </button>
      </div>

      <div role="tabpanel" id="adm-panel-outgoing" aria-labelledby="adm-tab-outgoing">
        <article class="card">
          <div class="fn-filter-bar">
            <label class="fn-field">
              <span>Клиент</span>
              <select id="adm-out-client">
                <option value="">Все клиенты</option>
              </select>
            </label>
            <label class="fn-field">
              <span>Статус</span>
              <select id="adm-out-status">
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
              <span>С даты</span>
              <input type="date" id="adm-out-from" />
            </label>
            <label class="fn-field">
              <span>По дату</span>
              <input type="date" id="adm-out-to" />
            </label>
            <label class="fn-field fn-field--search">
              <span>Поиск (номер, текст, ID, клиент)</span>
              <input type="search" id="adm-out-search" placeholder="+7 (999)…, текст или sms_id" />
            </label>
          </div>

          <div class="fn-actions-row" style="margin-bottom:14px">
            <button type="button" class="fn-btn-dark fn-btn-sm" id="adm-out-apply">Применить</button>
            <button type="button" class="outline fn-btn-sm" id="adm-out-reset">Сбросить</button>
          </div>

          <div class="fn-table-wrap" id="adm-out-wrap">
            <table class="fn-table fn-table--compact fn-table--fit">
              <thead>
                <tr>
                  <th>Время</th>
                  <th>Клиент / Рассылка</th>
                  <th>Отправитель</th>
                  <th>Получатель</th>
                  <th>Оператор связи</th>
                  <th>PDU / Финансы</th>
                  <th>Статус</th>
                  <th class="fn-col-text">Текст</th>
                </tr>
              </thead>
              <tbody id="adm-out-tbody">
                <tr><td colspan="8" class="fn-loading-state">Загрузка исходящих SMS…</td></tr>
              </tbody>
            </table>
          </div>
        </article>
      </div>

      <div role="tabpanel" id="adm-panel-incoming" aria-labelledby="adm-tab-incoming" hidden>
        <article class="card">
          <div class="fn-filter-bar">
            <label class="fn-field">
              <span>Клиент</span>
              <select id="adm-in-client">
                <option value="">Все клиенты</option>
              </select>
            </label>
            <label class="fn-field">
              <span>С даты</span>
              <input type="date" id="adm-in-from" />
            </label>
            <label class="fn-field">
              <span>По дату</span>
              <input type="date" id="adm-in-to" />
            </label>
            <label class="fn-field fn-field--search">
              <span>Поиск (номер, текст, ID, клиент)</span>
              <input type="search" id="adm-in-search" placeholder="+7 (999)…, текст или sms_id" />
            </label>
          </div>

          <div class="fn-actions-row" style="margin-bottom:14px">
            <button type="button" class="fn-btn-dark fn-btn-sm" id="adm-in-apply">Применить</button>
            <button type="button" class="outline fn-btn-sm" id="adm-in-reset">Сбросить</button>
          </div>

          <div class="fn-table-wrap" id="adm-in-wrap">
            <table class="fn-table fn-table--compact fn-table--fit">
              <thead>
                <tr>
                  <th>Время</th>
                  <th>Клиент</th>
                  <th>Отправитель</th>
                  <th>Оператор связи</th>
                  <th>Получатель</th>
                  <th>PDU / Финансы</th>
                  <th>Статус</th>
                  <th class="fn-col-text">Текст</th>
                </tr>
              </thead>
              <tbody id="adm-in-tbody">
                <tr><td colspan="8" class="fn-loading-state">Загрузка входящих SMS…</td></tr>
              </tbody>
            </table>
          </div>
        </article>
      </div>
    </ot-tabs>
  `;

  const refreshBtn = container.querySelector<HTMLButtonElement>('#adm-det-refresh')!;
  const tabOutgoing = container.querySelector<HTMLButtonElement>('#adm-tab-outgoing')!;
  const tabIncoming = container.querySelector<HTMLButtonElement>('#adm-tab-incoming')!;
  const panelOutgoing = container.querySelector<HTMLElement>('#adm-panel-outgoing')!;
  const panelIncoming = container.querySelector<HTMLElement>('#adm-panel-incoming')!;

  // Outgoing elements
  const outClientSelect = container.querySelector<HTMLSelectElement>('#adm-out-client')!;
  const outStatusSelect = container.querySelector<HTMLSelectElement>('#adm-out-status')!;
  const outFromInput = container.querySelector<HTMLInputElement>('#adm-out-from')!;
  const outToInput = container.querySelector<HTMLInputElement>('#adm-out-to')!;
  const outSearchInput = container.querySelector<HTMLInputElement>('#adm-out-search')!;
  const outApplyBtn = container.querySelector<HTMLButtonElement>('#adm-out-apply')!;
  const outResetBtn = container.querySelector<HTMLButtonElement>('#adm-out-reset')!;
  const outWrap = container.querySelector<HTMLElement>('#adm-out-wrap')!;
  const outTbody = container.querySelector<HTMLElement>('#adm-out-tbody')!;

  // Incoming elements
  const inClientSelect = container.querySelector<HTMLSelectElement>('#adm-in-client')!;
  const inFromInput = container.querySelector<HTMLInputElement>('#adm-in-from')!;
  const inToInput = container.querySelector<HTMLInputElement>('#adm-in-to')!;
  const inSearchInput = container.querySelector<HTMLInputElement>('#adm-in-search')!;
  const inApplyBtn = container.querySelector<HTMLButtonElement>('#adm-in-apply')!;
  const inResetBtn = container.querySelector<HTMLButtonElement>('#adm-in-reset')!;
  const inWrap = container.querySelector<HTMLElement>('#adm-in-wrap')!;
  const inTbody = container.querySelector<HTMLElement>('#adm-in-tbody')!;

  const dialogEl = document.getElementById('admin-dialog') as HTMLDialogElement | null;
  let modalPoller: AutoRefreshController | null = null;
  let detailOpenSeq = 0;
  let detailAbort: AbortController | null = null;
  let destroyed = false;
  let clientsReqSeq = 0;

  let appliedOutgoingFilters = {
    clientId: '',
    status: '',
    from: '',
    to: '',
    search: '',
  };

  let appliedIncomingFilters = {
    clientId: '',
    from: '',
    to: '',
    search: '',
  };

  const syncOutgoingFiltersFromInputs = () => {
    appliedOutgoingFilters = {
      clientId: outClientSelect.value,
      status: outStatusSelect.value,
      from: localDateInputToIsoBound(outFromInput.value, false) ?? '',
      to: localDateInputToIsoBound(outToInput.value, true) ?? '',
      search: outSearchInput.value.trim(),
    };
  };

  const syncIncomingFiltersFromInputs = () => {
    appliedIncomingFilters = {
      clientId: inClientSelect.value,
      from: localDateInputToIsoBound(inFromInput.value, false) ?? '',
      to: localDateInputToIsoBound(inToInput.value, true) ?? '',
      search: inSearchInput.value.trim(),
    };
  };

  const isPendingTask = (t: { kind: string; status: string; billingStatus: string | null }) =>
    t.kind === 'outgoing' &&
    (t.billingStatus === 'held' ||
      t.status === 'queued' ||
      t.status === 'sending' ||
      t.status === 'sent');

  const stopModalPoller = () => {
    modalPoller?.stop();
    modalPoller = null;
  };

  const cancelDetailFetch = () => {
    detailOpenSeq += 1;
    detailAbort?.abort();
    detailAbort = null;
  };

  const onDialogClose = () => {
    stopModalPoller();
    cancelDetailFetch();
    dialogEl?.classList.remove('fn-dialog--wide');
  };
  dialogEl?.addEventListener('close', onDialogClose);

  const openTaskDetail = async (task: AdminSmsTaskDto) => {
    stopModalPoller();
    cancelDetailFetch();
    const seq = ++detailOpenSeq;
    const titlePrefix = task.kind === 'outgoing' ? 'Отправка SMS' : 'Получение SMS';
    const title = `${titlePrefix}: ${formatPhoneDisplay(task.senderNumber)} → ${formatPhoneDisplay(task.recipientNumber)}`;

    dialogEl?.classList.add('fn-dialog--wide');
    openDialog(
      'admin-dialog',
      title,
      `<div class="fn-loading-state">Загрузка подробных данных процедуры…</div>`,
    );

    const detailUrl = `/api/admin/details/${encodeURIComponent(task.kind)}/${encodeURIComponent(task.id)}`;
    let lastDetailSig = '';

    const loadDetail = async (isBackground: boolean): Promise<AdminSmsTaskDetailDto | null> => {
      if (seq !== detailOpenSeq || !dialogEl?.open) return null;
      detailAbort?.abort();
      const controller = new AbortController();
      detailAbort = controller;

      try {
        const detail = await apiRequest<AdminSmsTaskDetailDto>(detailUrl, {
          signal: controller.signal,
        });
        if (seq !== detailOpenSeq || controller.signal.aborted || !dialogEl?.open) {
          if (seq === detailOpenSeq) stopModalPoller();
          return null;
        }

        const nextSig = JSON.stringify({
          status: detail.status,
          billingStatus: detail.billingStatus,
          heldKopeks: detail.heldKopeks,
          chargedKopeks: detail.chargedKopeks,
          actualPdu: detail.actualPdu,
          senderOperator: detail.senderOperator,
          senderGar: detail.senderGar,
          recipientOperator: detail.recipientOperator,
          recipientGar: detail.recipientGar,
          providerMessageId: detail.providerMessageId,
          providerSent: detail.providerSent,
          providerDelivered: detail.providerDelivered,
          providerErrorRaw: detail.providerErrorRaw,
          deliveredAt: detail.deliveredAt,
          updatedAt: detail.updatedAt,
          events: detail.procedureEvents.map((e) => e.id),
          webhooks: detail.relatedWebhooks.map((w) => [w.id, w.parsedOk]),
          ledger: detail.ledgerTransactions.map((l) => l.id),
          jobs: detail.queueJobs.map((j) => [j.id, j.state, j.retryCount, j.completedOn]),
        });

        if (nextSig !== lastDetailSig) {
          const bodyEl = dialogEl.querySelector<HTMLElement>('.fn-dialog-body');
          const prevScrollTop = bodyEl?.scrollTop ?? 0;
          const prevDetailsOpen = new Map<string, boolean>();
          if (isBackground && bodyEl) {
            bodyEl.querySelectorAll<HTMLDetailsElement>('details[data-detail-key]').forEach((d) => {
              const key = d.dataset.detailKey;
              if (key) prevDetailsOpen.set(key, d.open);
            });
          }
          lastDetailSig = nextSig;
          openDialog('admin-dialog', title, renderTaskDetailHtml(detail));
          if (isBackground && bodyEl) {
            if (prevDetailsOpen.size > 0) {
              bodyEl.querySelectorAll<HTMLDetailsElement>('details[data-detail-key]').forEach((d) => {
                const key = d.dataset.detailKey;
                if (key && prevDetailsOpen.has(key)) {
                  d.open = prevDetailsOpen.get(key)!;
                }
              });
            }
            bodyEl.scrollTop = prevScrollTop;
          }
          if (isBackground) {
            void outgoingTable.refresh(true).catch(() => {});
          }
        }

        if (!isPendingTask(detail)) {
          stopModalPoller();
        }
        return detail;
      } finally {
        if (detailAbort === controller) {
          detailAbort = null;
        }
      }
    };

    try {
      const initialDetail = await loadDetail(false);
      if (seq === detailOpenSeq && dialogEl?.open && initialDetail && isPendingTask(initialDetail)) {
        modalPoller = createAutoRefresh({
          task: async (isBackground) => {
            await loadDetail(isBackground);
          },
          fastIntervalMs: 4_000,
          idleIntervalMs: 4_000,
          isActive: () => seq === detailOpenSeq && Boolean(dialogEl?.open),
          isHot: () => true,
        });
        modalPoller.start(false);
      }
    } catch (err) {
      if (seq !== detailOpenSeq || (err instanceof Error && err.name === 'AbortError')) {
        return;
      }
      const msg = err instanceof ApiError ? err.message : 'Не удалось загрузить детализацию задачи';
      if (dialogEl?.open) {
        openDialog(
          'admin-dialog',
          title,
          `<div class="fn-alert" data-variant="danger">${escapeHtml(msg)}</div>`,
        );
      }
      showToast(msg, 'danger');
    }
  };

  const loadClients = async () => {
    if (destroyed) return;
    const seq = ++clientsReqSeq;
    try {
      const res = await apiRequest<AdminClientDto[] | { items: AdminClientDto[] }>(
        '/api/admin/clients',
      );
      if (destroyed || seq !== clientsReqSeq) return;
      const list = Array.isArray(res) ? res : res.items ?? [];
      const optionsHtml = `<option value="">Все клиенты</option>${list
        .map((c) => `<option value="${c.id}">${escapeHtml(c.companyName)}</option>`)
        .join('')}`;

      updateSelectOptionsSafely(outClientSelect, optionsHtml);
      updateSelectOptionsSafely(inClientSelect, optionsHtml);
    } catch {
      // Non-fatal
    }
  };

  const attachRowDelegation = (tbodyEl: HTMLElement, getItems: () => AdminSmsTaskDto[]) => {
    const triggerFromTarget = (el: HTMLElement | null) => {
      const tr = el?.closest<HTMLTableRowElement>('tr[data-task-id]');
      if (!tr) return;
      const taskId = tr.dataset.taskId;
      const task = getItems().find((item) => item.id === taskId);
      if (task) void openTaskDetail(task);
    };
    tbodyEl.addEventListener('click', (e) => {
      triggerFromTarget(e.target as HTMLElement | null);
    });
    tbodyEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        const tr = (e.target as HTMLElement | null)?.closest<HTMLTableRowElement>('tr[data-task-id]');
        if (!tr) return;
        e.preventDefault();
        triggerFromTarget(tr);
      }
    });
  };

  const outgoingTable = createCursorInfiniteTable<AdminSmsTaskDto>({
    tbody: outTbody,
    tableWrap: outWrap,
    colSpan: 8,
    pageSize: 30,
    visibilityEl: panelOutgoing,
    emptyText: 'Исходящих SMS не найдено',
    errorText: 'Не удалось загрузить исходящие SMS',
    loadingText: 'Загрузка исходящих SMS…',
    getId: (t) => t.id,
    getItemSignature: (t) => [
      t.id,
      t.status,
      t.billingStatus,
      t.pdu,
      t.heldKopeks,
      t.chargedKopeks,
      t.providerMessageId,
      t.providerErrorRaw,
      t.eventsCount,
      t.hasUndocumentedData,
      t.recipientOperator,
      t.recipientGar,
    ],
    fetchPage: ({ cursor, limit }) =>
      apiRequest<PaginatedResponse<AdminSmsTaskDto>>(
        `/api/admin/details${buildQuery({
          direction: 'outgoing',
          clientId: appliedOutgoingFilters.clientId || undefined,
          status: appliedOutgoingFilters.status || undefined,
          from: appliedOutgoingFilters.from || undefined,
          to: appliedOutgoingFilters.to || undefined,
          search: appliedOutgoingFilters.search || undefined,
          limit,
          cursor: cursor ?? undefined,
        })}`,
      ),
    renderRow: (t) => {
      const financeHtml = t.billingStatus
        ? `<div>${t.pdu} PDU</div><div>${renderBillingBadge(t.billingStatus, t.heldKopeks, t.chargedKopeks)}</div>`
        : `<div>${t.pdu} PDU</div><div class="fn-money-muted">—</div>`;
      const extraMark = t.hasUndocumentedData
        ? `<div class="fn-field-hint" style="color:var(--fn-warning);font-weight:600">Есть неразобранные поля</div>`
        : '';
      const errMark =
        t.providerErrorRaw && t.status === 'failed'
          ? `<div class="fn-field-hint" style="color:var(--fn-danger);max-width:220px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis" title="${escapeHtml(t.providerErrorRaw)}">${escapeHtml(t.providerErrorRaw)}</div>`
          : '';

      return `
        <tr class="fn-row-clickable" data-task-id="${escapeHtml(t.id)}" tabindex="0" title="Нажмите для подробной информации по процедуре">
          <td class="tabular">${renderDateTimeCell(t.createdAt)}</td>
          <td class="fn-col-campaign">
            <div style="font-weight:500">${escapeHtml(t.clientCompanyName)}</div>
            ${t.campaignName ? `<div class="fn-field-hint">Рассылка: ${escapeHtml(t.campaignName)}</div>` : ''}
          </td>
          <td class="tabular" style="white-space:nowrap">${escapeHtml(formatPhoneDisplay(t.senderNumber))}</td>
          <td class="tabular fn-phone-primary">${renderPrimaryPhoneCell(t.recipientNumber, 'outgoing')}</td>
          <td class="fn-col-carrier">${renderCarrierCell(t.recipientOperator, t.recipientGar, {
            direction: normalizePhone(t.recipientNumber).direction,
          })}</td>
          <td class="tabular fn-col-finance">${financeHtml}</td>
          <td>
            ${renderStatusBadge(t.status)}
            ${extraMark}
            ${errMark}
          </td>
          <td class="fn-col-text">
            <div class="fn-text-cell">
              <div class="fn-text-preview">${escapeHtml(t.text)}</div>
            </div>
          </td>
        </tr>
      `;
    },
  });

  const incomingTable = createCursorInfiniteTable<AdminSmsTaskDto>({
    tbody: inTbody,
    tableWrap: inWrap,
    colSpan: 8,
    pageSize: 30,
    visibilityEl: panelIncoming,
    emptyText: 'Входящих SMS не найдено',
    errorText: 'Не удалось загрузить входящие SMS',
    loadingText: 'Загрузка входящих SMS…',
    getId: (t) => t.id,
    getItemSignature: (t) => [
      t.id,
      t.status,
      t.pdu,
      t.providerMessageId,
      t.eventsCount,
      t.hasUndocumentedData,
      t.senderOperator,
      t.senderGar,
    ],
    fetchPage: ({ cursor, limit }) =>
      apiRequest<PaginatedResponse<AdminSmsTaskDto>>(
        `/api/admin/details${buildQuery({
          direction: 'incoming',
          clientId: appliedIncomingFilters.clientId || undefined,
          from: appliedIncomingFilters.from || undefined,
          to: appliedIncomingFilters.to || undefined,
          search: appliedIncomingFilters.search || undefined,
          limit,
          cursor: cursor ?? undefined,
        })}`,
      ),
    renderRow: (t) => {
      const extraMark = t.hasUndocumentedData
        ? `<div class="fn-field-hint" style="color:var(--fn-warning);font-weight:600">Есть неразобранные поля</div>`
        : '';

      return `
        <tr class="fn-row-clickable" data-task-id="${escapeHtml(t.id)}" tabindex="0" title="Нажмите для подробной информации по процедуре">
          <td class="tabular">${renderDateTimeCell(t.createdAt)}</td>
          <td class="fn-col-campaign">
            <div style="font-weight:500">${escapeHtml(t.clientCompanyName)}</div>
          </td>
          <td class="tabular fn-phone-primary">${renderPrimaryPhoneCell(t.senderNumber, 'incoming')}</td>
          <td class="fn-col-carrier">${renderCarrierCell(t.senderOperator, t.senderGar, {
            direction: normalizePhone(t.senderNumber).direction,
          })}</td>
          <td class="tabular" style="white-space:nowrap">${escapeHtml(formatPhoneDisplay(t.recipientNumber))}</td>
          <td class="tabular fn-col-finance">
            <div>${t.pdu} PDU</div>
            <div class="fn-money-muted">0,00 ₽</div>
          </td>
          <td>
            ${renderStatusBadge(t.status)}
            ${extraMark}
          </td>
          <td class="fn-col-text">
            <div class="fn-text-cell">
              <div class="fn-text-preview">${escapeHtml(t.text)}</div>
            </div>
          </td>
        </tr>
      `;
    },
  });

  attachRowDelegation(outTbody, () => outgoingTable.getItems());
  attachRowDelegation(inTbody, () => incomingTable.getItems());

  const outgoingPoller = createAutoRefresh({
    task: async (isBackground) => {
      await outgoingTable.refresh(isBackground);
    },
    fastIntervalMs: 4_000,
    idleIntervalMs: 12_000,
    watchVisibilityEl: panelOutgoing,
    isHot: () => outgoingTable.getLiveItems().some((t) => isPendingTask(t)),
  });

  const incomingPoller = createAutoRefresh({
    task: async (isBackground) => {
      await incomingTable.refresh(isBackground);
    },
    fastIntervalMs: 10_000,
    idleIntervalMs: 10_000,
    watchVisibilityEl: panelIncoming,
  });

  let incomingBootstrapped = false;

  const activateTab = (which: 'outgoing' | 'incoming') => {
    const changed = activeTab !== which;
    activeTab = which;
    tabOutgoing.setAttribute('aria-selected', String(which === 'outgoing'));
    tabIncoming.setAttribute('aria-selected', String(which === 'incoming'));
    panelOutgoing.hidden = which !== 'outgoing';
    panelIncoming.hidden = which !== 'incoming';
    if (!changed) return;
    if (which === 'incoming' && !incomingBootstrapped) {
      incomingBootstrapped = true;
      void incomingTable
        .reset({ showLoading: true })
        .catch(() => {})
        .then(() => incomingPoller.start(false));
    }
  };

  tabOutgoing.addEventListener('click', () => activateTab('outgoing'));
  tabIncoming.addEventListener('click', () => activateTab('incoming'));
  container.querySelector('#admin-details-tabs')?.addEventListener('ot-tab-change', (e) => {
    const detail = (e as CustomEvent<{ index?: number }>).detail;
    if (detail?.index === 0) activateTab('outgoing');
    else if (detail?.index === 1) activateTab('incoming');
  });

  // Outgoing events
  const applyOutgoing = () => {
    syncOutgoingFiltersFromInputs();
    void outgoingTable
      .reset({ showLoading: true })
      .catch((err) => {
        showToast(err instanceof ApiError ? err.message : 'Не удалось загрузить исходящие SMS', 'danger');
      })
      .then(() => outgoingPoller.reschedule());
  };
  outApplyBtn.addEventListener('click', applyOutgoing);
  outSearchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') applyOutgoing();
  });
  outResetBtn.addEventListener('click', () => {
    outClientSelect.value = '';
    outStatusSelect.value = '';
    outFromInput.value = '';
    outToInput.value = '';
    outSearchInput.value = '';
    applyOutgoing();
  });

  // Incoming events
  const applyIncoming = () => {
    syncIncomingFiltersFromInputs();
    void incomingTable
      .reset({ showLoading: true })
      .catch((err) => {
        showToast(err instanceof ApiError ? err.message : 'Не удалось загрузить входящие SMS', 'danger');
      })
      .then(() => incomingPoller.reschedule());
  };
  inApplyBtn.addEventListener('click', applyIncoming);
  inSearchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') applyIncoming();
  });
  inResetBtn.addEventListener('click', () => {
    inClientSelect.value = '';
    inFromInput.value = '';
    inToInput.value = '';
    inSearchInput.value = '';
    applyIncoming();
  });

  refreshBtn.addEventListener('click', () => {
    if (activeTab === 'incoming') {
      void incomingTable
        .reset({ showLoading: false })
        .catch((err) => {
          showToast(err instanceof ApiError ? err.message : 'Не удалось обновить входящие SMS', 'danger');
        })
        .then(() => incomingPoller.reschedule());
    } else {
      void outgoingTable
        .reset({ showLoading: false })
        .catch((err) => {
          showToast(err instanceof ApiError ? err.message : 'Не удалось обновить исходящие SMS', 'danger');
        })
        .then(() => outgoingPoller.reschedule());
    }
  });

  void loadClients();
  void outgoingTable
    .reset({ showLoading: true })
    .catch(() => {})
    .then(() => outgoingPoller.start(false));

  return () => {
    destroyed = true;
    clientsReqSeq += 1;
    outgoingPoller.stop();
    incomingPoller.stop();
    outgoingTable.destroy();
    incomingTable.destroy();
    stopModalPoller();
    cancelDetailFetch();
    dialogEl?.removeEventListener('close', onDialogClose);
    dialogEl?.classList.remove('fn-dialog--wide');
  };
}
