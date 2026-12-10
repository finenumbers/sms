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
  openDialog,
  renderBillingBadge,
  renderCarrierCell,
  renderDateTimeCell,
  renderStatusBadge,
  showToast,
  txTypeLabel,
} from '../lib/dom';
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
                    ? `<details class="fn-details" open><summary>Полный JSON события</summary><pre class="fn-pre-box" style="margin-top:8px">${escapeHtml(prettyJson(e.rawPayload))}</pre></details>`
                    : ''
                }
                ${
                  e.rawText
                    ? `<details class="fn-details" style="margin-top:6px"><summary>Сырой текст тела (rawBody)</summary><pre class="fn-pre-box" style="margin-top:8px">${escapeHtml(e.rawText)}</pre></details>`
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
                <details class="fn-details" ${w.parsedOk ? '' : 'open'}>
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
                <table class="fn-table fn-table--compact">
                  <thead>
                    <tr>
                      <th>Время</th>
                      <th>Операция</th>
                      <th>Сумма</th>
                      <th>Баланс после</th>
                      <th>Резерв после</th>
                      <th>Комментарий</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${detail.ledgerTransactions
                      .map(
                        (tx) => `
                          <tr>
                            <td class="tabular" style="white-space:nowrap">${escapeHtml(formatDateTime(tx.createdAt))}</td>
                            <td>${escapeHtml(txTypeLabel(tx.txType))}</td>
                            <td class="tabular">${escapeHtml(formatKopeks(tx.amountKopeks))}</td>
                            <td class="tabular">${escapeHtml(formatKopeks(tx.balanceAfterKopeks))}</td>
                            <td class="tabular">${escapeHtml(formatKopeks(tx.heldAfterKopeks))}</td>
                            <td>${escapeHtml(tx.comment || '—')}</td>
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
  let outgoingPage = 1;
  let incomingPage = 1;
  const limit = 30;
  let currentOutgoingItems: AdminSmsTaskDto[] = [];
  let currentIncomingItems: AdminSmsTaskDto[] = [];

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
            <label class="fn-field" style="flex:1 1 220px;max-width:340px">
              <span>Поиск (номер, текст, ID, клиент)</span>
              <input type="search" id="adm-out-search" placeholder="+7 (999)…, текст или sms_id" />
            </label>
          </div>

          <div class="fn-actions-row" style="margin-bottom:14px">
            <button type="button" class="fn-btn-dark fn-btn-sm" id="adm-out-apply">Применить</button>
            <button type="button" class="outline fn-btn-sm" id="adm-out-reset">Сбросить</button>
          </div>

          <div class="fn-table-wrap">
            <table class="fn-table fn-table--compact">
              <thead>
                <tr>
                  <th>Время</th>
                  <th>Клиент / Рассылка</th>
                  <th>Отправитель</th>
                  <th>Получатель</th>
                  <th>Оператор связи</th>
                  <th>Текст</th>
                  <th>PDU / Финансы</th>
                  <th>Статус</th>
                  <th>Provider ID</th>
                </tr>
              </thead>
              <tbody id="adm-out-tbody">
                <tr><td colspan="9" class="fn-loading-state">Загрузка исходящих SMS…</td></tr>
              </tbody>
            </table>
          </div>

          <div class="fn-pagination" id="adm-out-pagination" hidden>
            <span id="adm-out-page-info"></span>
            <div class="fn-actions-row">
              <button type="button" class="outline fn-btn-sm" id="adm-out-prev">← Назад</button>
              <button type="button" class="outline fn-btn-sm" id="adm-out-next">Вперёд →</button>
            </div>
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
            <label class="fn-field" style="flex:1 1 220px;max-width:340px">
              <span>Поиск (номер, текст, ID, клиент)</span>
              <input type="search" id="adm-in-search" placeholder="+7 (999)…, текст или sms_id" />
            </label>
          </div>

          <div class="fn-actions-row" style="margin-bottom:14px">
            <button type="button" class="fn-btn-dark fn-btn-sm" id="adm-in-apply">Применить</button>
            <button type="button" class="outline fn-btn-sm" id="adm-in-reset">Сбросить</button>
          </div>

          <div class="fn-table-wrap">
            <table class="fn-table fn-table--compact">
              <thead>
                <tr>
                  <th>Время</th>
                  <th>Клиент</th>
                  <th>Отправитель</th>
                  <th>Оператор связи</th>
                  <th>Получатель</th>
                  <th>Текст</th>
                  <th>PDU / Финансы</th>
                  <th>Статус</th>
                  <th>Provider ID</th>
                </tr>
              </thead>
              <tbody id="adm-in-tbody">
                <tr><td colspan="9" class="fn-loading-state">Загрузка входящих SMS…</td></tr>
              </tbody>
            </table>
          </div>

          <div class="fn-pagination" id="adm-in-pagination" hidden>
            <span id="adm-in-page-info"></span>
            <div class="fn-actions-row">
              <button type="button" class="outline fn-btn-sm" id="adm-in-prev">← Назад</button>
              <button type="button" class="outline fn-btn-sm" id="adm-in-next">Вперёд →</button>
            </div>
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
  const outTbody = container.querySelector<HTMLElement>('#adm-out-tbody')!;
  const outPagination = container.querySelector<HTMLElement>('#adm-out-pagination')!;
  const outPageInfo = container.querySelector<HTMLElement>('#adm-out-page-info')!;
  const outPrevBtn = container.querySelector<HTMLButtonElement>('#adm-out-prev')!;
  const outNextBtn = container.querySelector<HTMLButtonElement>('#adm-out-next')!;

  // Incoming elements
  const inClientSelect = container.querySelector<HTMLSelectElement>('#adm-in-client')!;
  const inFromInput = container.querySelector<HTMLInputElement>('#adm-in-from')!;
  const inToInput = container.querySelector<HTMLInputElement>('#adm-in-to')!;
  const inSearchInput = container.querySelector<HTMLInputElement>('#adm-in-search')!;
  const inApplyBtn = container.querySelector<HTMLButtonElement>('#adm-in-apply')!;
  const inResetBtn = container.querySelector<HTMLButtonElement>('#adm-in-reset')!;
  const inTbody = container.querySelector<HTMLElement>('#adm-in-tbody')!;
  const inPagination = container.querySelector<HTMLElement>('#adm-in-pagination')!;
  const inPageInfo = container.querySelector<HTMLElement>('#adm-in-page-info')!;
  const inPrevBtn = container.querySelector<HTMLButtonElement>('#adm-in-prev')!;
  const inNextBtn = container.querySelector<HTMLButtonElement>('#adm-in-next')!;

  const dialogEl = document.getElementById('admin-dialog') as HTMLDialogElement | null;
  let modalPoller: AutoRefreshController | null = null;

  let lastOutgoingSig = '';
  let outgoingReqSeq = 0;
  let appliedOutgoingFilters = {
    clientId: '',
    status: '',
    from: '',
    to: '',
    search: '',
  };

  let lastIncomingSig = '';
  let incomingReqSeq = 0;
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
      from: outFromInput.value,
      to: outToInput.value,
      search: outSearchInput.value.trim(),
    };
  };

  const syncIncomingFiltersFromInputs = () => {
    appliedIncomingFilters = {
      clientId: inClientSelect.value,
      from: inFromInput.value,
      to: inToInput.value,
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

  const onDialogClose = () => {
    stopModalPoller();
    dialogEl?.classList.remove('fn-dialog--wide');
  };
  dialogEl?.addEventListener('close', onDialogClose);

  const openTaskDetail = async (task: AdminSmsTaskDto) => {
    stopModalPoller();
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
      const detail = await apiRequest<AdminSmsTaskDetailDto>(detailUrl);
      if (!dialogEl?.open) {
        stopModalPoller();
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
        lastDetailSig = nextSig;
        openDialog('admin-dialog', title, renderTaskDetailHtml(detail));
        if (isBackground && bodyEl) {
          bodyEl.scrollTop = prevScrollTop;
        }
        if (isBackground) {
          void loadOutgoingTasks(true);
        }
      }

      if (!isPendingTask(detail)) {
        stopModalPoller();
      }
      return detail;
    };

    try {
      const initialDetail = await loadDetail(false);
      if (dialogEl?.open && initialDetail && isPendingTask(initialDetail)) {
        modalPoller = createAutoRefresh({
          task: async (isBackground) => {
            await loadDetail(isBackground);
          },
          fastIntervalMs: 4_000,
          idleIntervalMs: 4_000,
          isActive: () => Boolean(dialogEl?.open),
          isHot: () => true,
        });
        modalPoller.start(false);
      }
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Не удалось загрузить детализацию задачи';
      openDialog(
        'admin-dialog',
        title,
        `<div class="fn-alert" data-variant="danger">${escapeHtml(msg)}</div>`,
      );
      showToast(msg, 'danger');
    }
  };

  const loadClients = async () => {
    try {
      const res = await apiRequest<AdminClientDto[] | { items: AdminClientDto[] }>(
        '/api/admin/clients',
      );
      const list = Array.isArray(res) ? res : res.items ?? [];
      const optionsHtml = `<option value="">Все клиенты</option>${list
        .map((c) => `<option value="${c.id}">${escapeHtml(c.companyName)}</option>`)
        .join('')}`;

      const prevOut = outClientSelect.value;
      outClientSelect.innerHTML = optionsHtml;
      if (prevOut) outClientSelect.value = prevOut;

      const prevIn = inClientSelect.value;
      inClientSelect.innerHTML = optionsHtml;
      if (prevIn) inClientSelect.value = prevIn;
    } catch {
      // Non-fatal
    }
  };

  const bindRowHandlers = (tbodyEl: HTMLElement, items: AdminSmsTaskDto[]) => {
    tbodyEl.querySelectorAll<HTMLTableRowElement>('[data-task-idx]').forEach((tr) => {
      const trigger = () => {
        const idx = Number(tr.dataset.taskIdx);
        const task = items[idx];
        if (task) void openTaskDetail(task);
      };
      tr.addEventListener('click', trigger);
      tr.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          trigger();
        }
      });
    });
  };

  const loadOutgoingTasks = async (isBackground = false) => {
    const seq = ++outgoingReqSeq;
    try {
      const qs = buildQuery({
        direction: 'outgoing',
        clientId: appliedOutgoingFilters.clientId || undefined,
        status: appliedOutgoingFilters.status || undefined,
        from: appliedOutgoingFilters.from || undefined,
        to: appliedOutgoingFilters.to || undefined,
        search: appliedOutgoingFilters.search || undefined,
        page: outgoingPage,
        limit,
      });

      const res = await apiRequest<PaginatedResponse<AdminSmsTaskDto>>(`/api/admin/details${qs}`);
      if (seq !== outgoingReqSeq) return;

      currentOutgoingItems = res.items;
      const nextSig = JSON.stringify({
        total: res.total,
        page: res.page,
        items: res.items.map((t) => [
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
        ]),
      });

      if (nextSig === lastOutgoingSig && lastOutgoingSig !== '') {
        return;
      }
      lastOutgoingSig = nextSig;

      if (res.items.length === 0) {
        outTbody.innerHTML = `<tr><td colspan="9" class="fn-empty-state">Исходящих SMS не найдено</td></tr>`;
        outPagination.hidden = true;
        return;
      }

      outTbody.innerHTML = res.items
        .map((t, idx) => {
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
            <tr class="fn-row-clickable" data-task-idx="${idx}" tabindex="0" title="Нажмите для подробной информации по процедуре">
              <td class="tabular">${renderDateTimeCell(t.createdAt)}</td>
              <td class="fn-col-campaign">
                <div style="font-weight:500">${escapeHtml(t.clientCompanyName)}</div>
                ${t.campaignName ? `<div class="fn-field-hint">Рассылка: ${escapeHtml(t.campaignName)}</div>` : ''}
              </td>
              <td class="tabular" style="white-space:nowrap">${escapeHtml(formatPhoneDisplay(t.senderNumber))}</td>
              <td class="tabular fn-phone-primary">${escapeHtml(formatPhoneDisplay(t.recipientNumber))}</td>
              <td class="fn-col-carrier">${renderCarrierCell(t.recipientOperator, t.recipientGar, {
                direction: normalizePhone(t.recipientNumber).direction,
              })}</td>
              <td>
                <div class="fn-text-preview">${escapeHtml(t.text)}</div>
              </td>
              <td class="tabular fn-col-finance">${financeHtml}</td>
              <td>
                ${renderStatusBadge(t.status)}
                ${extraMark}
                ${errMark}
              </td>
              <td class="tabular" style="font-size:12px;white-space:nowrap">
                ${t.providerMessageId ? `<code>${escapeHtml(t.providerMessageId)}</code>` : '<span class="fn-field-hint">—</span>'}
              </td>
            </tr>
          `;
        })
        .join('');

      bindRowHandlers(outTbody, currentOutgoingItems);

      const totalPages = Math.max(1, Math.ceil(res.total / res.limit));
      outPagination.hidden = res.total <= res.limit && outgoingPage === 1;
      outPageInfo.textContent = `Показано ${res.items.length} из ${res.total} · Стр. ${res.page} / ${totalPages}`;
      outPrevBtn.disabled = res.page <= 1;
      outNextBtn.disabled = res.page >= totalPages;
    } catch (err) {
      if (!isBackground && lastOutgoingSig === '') {
        outTbody.innerHTML = `<tr><td colspan="9" class="fn-empty-state">Не удалось загрузить исходящие SMS</td></tr>`;
      }
      console.error(err);
      if (isBackground) throw err;
    }
  };

  const loadIncomingTasks = async (isBackground = false) => {
    const seq = ++incomingReqSeq;
    try {
      const qs = buildQuery({
        direction: 'incoming',
        clientId: appliedIncomingFilters.clientId || undefined,
        from: appliedIncomingFilters.from || undefined,
        to: appliedIncomingFilters.to || undefined,
        search: appliedIncomingFilters.search || undefined,
        page: incomingPage,
        limit,
      });

      const res = await apiRequest<PaginatedResponse<AdminSmsTaskDto>>(`/api/admin/details${qs}`);
      if (seq !== incomingReqSeq) return;

      currentIncomingItems = res.items;
      const nextSig = JSON.stringify({
        total: res.total,
        page: res.page,
        items: res.items.map((t) => [
          t.id,
          t.status,
          t.pdu,
          t.providerMessageId,
          t.eventsCount,
          t.hasUndocumentedData,
          t.senderOperator,
          t.senderGar,
        ]),
      });

      if (nextSig === lastIncomingSig && lastIncomingSig !== '') {
        return;
      }
      lastIncomingSig = nextSig;

      if (res.items.length === 0) {
        inTbody.innerHTML = `<tr><td colspan="9" class="fn-empty-state">Входящих SMS не найдено</td></tr>`;
        inPagination.hidden = true;
        return;
      }

      inTbody.innerHTML = res.items
        .map((t, idx) => {
          const extraMark = t.hasUndocumentedData
            ? `<div class="fn-field-hint" style="color:var(--fn-warning);font-weight:600">Есть неразобранные поля</div>`
            : '';

          return `
            <tr class="fn-row-clickable" data-task-idx="${idx}" tabindex="0" title="Нажмите для подробной информации по процедуре">
              <td class="tabular">${renderDateTimeCell(t.createdAt)}</td>
              <td class="fn-col-campaign">
                <div style="font-weight:500">${escapeHtml(t.clientCompanyName)}</div>
              </td>
              <td class="tabular fn-phone-primary">${escapeHtml(formatPhoneDisplay(t.senderNumber))}</td>
              <td class="fn-col-carrier">${renderCarrierCell(t.senderOperator, t.senderGar, {
                direction: normalizePhone(t.senderNumber).direction,
              })}</td>
              <td class="tabular" style="white-space:nowrap">${escapeHtml(formatPhoneDisplay(t.recipientNumber))}</td>
              <td>
                <div class="fn-text-preview">${escapeHtml(t.text)}</div>
              </td>
              <td class="tabular fn-col-finance">
                <div>${t.pdu} PDU</div>
                <div class="fn-money-muted">0,00 ₽</div>
              </td>
              <td>
                ${renderStatusBadge(t.status)}
                ${extraMark}
              </td>
              <td class="tabular" style="font-size:12px;white-space:nowrap">
                ${t.providerMessageId ? `<code>${escapeHtml(t.providerMessageId)}</code>` : '<span class="fn-field-hint">—</span>'}
              </td>
            </tr>
          `;
        })
        .join('');

      bindRowHandlers(inTbody, currentIncomingItems);

      const totalPages = Math.max(1, Math.ceil(res.total / res.limit));
      inPagination.hidden = res.total <= res.limit && incomingPage === 1;
      inPageInfo.textContent = `Показано ${res.items.length} из ${res.total} · Стр. ${res.page} / ${totalPages}`;
      inPrevBtn.disabled = res.page <= 1;
      inNextBtn.disabled = res.page >= totalPages;
    } catch (err) {
      if (!isBackground && lastIncomingSig === '') {
        inTbody.innerHTML = `<tr><td colspan="9" class="fn-empty-state">Не удалось загрузить входящие SMS</td></tr>`;
      }
      console.error(err);
      if (isBackground) throw err;
    }
  };

  const outgoingPoller = createAutoRefresh({
    task: (isBackground) => loadOutgoingTasks(isBackground),
    fastIntervalMs: 4_000,
    idleIntervalMs: 12_000,
    watchVisibilityEl: panelOutgoing,
    isHot: () => currentOutgoingItems.some((t) => isPendingTask(t)),
  });

  const incomingPoller = createAutoRefresh({
    task: (isBackground) => loadIncomingTasks(isBackground),
    fastIntervalMs: 10_000,
    idleIntervalMs: 10_000,
    watchVisibilityEl: panelIncoming,
  });

  const selectTab = (which: 'outgoing' | 'incoming') => {
    activeTab = which;
    tabOutgoing.setAttribute('aria-selected', String(which === 'outgoing'));
    tabIncoming.setAttribute('aria-selected', String(which === 'incoming'));
    panelOutgoing.hidden = which !== 'outgoing';
    panelIncoming.hidden = which !== 'incoming';
    if (which === 'incoming' && lastIncomingSig === '') {
      void incomingPoller.triggerNow(false);
    }
  };

  tabOutgoing.addEventListener('click', () => selectTab('outgoing'));
  tabIncoming.addEventListener('click', () => selectTab('incoming'));
  container.querySelector('#admin-details-tabs')?.addEventListener('ot-tab-change', (e) => {
    const detail = (e as CustomEvent<{ index?: number }>).detail;
    if (detail?.index === 0) {
      activeTab = 'outgoing';
    } else if (detail?.index === 1) {
      activeTab = 'incoming';
      if (lastIncomingSig === '') {
        void incomingPoller.triggerNow(false);
      }
    }
  });

  // Outgoing events
  outApplyBtn.addEventListener('click', () => {
    syncOutgoingFiltersFromInputs();
    outgoingPage = 1;
    lastOutgoingSig = '';
    void loadOutgoingTasks(false).then(() => outgoingPoller.reschedule());
  });
  outSearchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      syncOutgoingFiltersFromInputs();
      outgoingPage = 1;
      lastOutgoingSig = '';
      void loadOutgoingTasks(false).then(() => outgoingPoller.reschedule());
    }
  });
  outResetBtn.addEventListener('click', () => {
    outClientSelect.value = '';
    outStatusSelect.value = '';
    outFromInput.value = '';
    outToInput.value = '';
    outSearchInput.value = '';
    syncOutgoingFiltersFromInputs();
    outgoingPage = 1;
    lastOutgoingSig = '';
    void loadOutgoingTasks(false).then(() => outgoingPoller.reschedule());
  });
  outPrevBtn.addEventListener('click', () => {
    if (outgoingPage > 1) {
      outgoingPage -= 1;
      lastOutgoingSig = '';
      void loadOutgoingTasks(false).then(() => outgoingPoller.reschedule());
    }
  });
  outNextBtn.addEventListener('click', () => {
    outgoingPage += 1;
    lastOutgoingSig = '';
    void loadOutgoingTasks(false).then(() => outgoingPoller.reschedule());
  });

  // Incoming events
  inApplyBtn.addEventListener('click', () => {
    syncIncomingFiltersFromInputs();
    incomingPage = 1;
    lastIncomingSig = '';
    void loadIncomingTasks(false).then(() => incomingPoller.reschedule());
  });
  inSearchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      syncIncomingFiltersFromInputs();
      incomingPage = 1;
      lastIncomingSig = '';
      void loadIncomingTasks(false).then(() => incomingPoller.reschedule());
    }
  });
  inResetBtn.addEventListener('click', () => {
    inClientSelect.value = '';
    inFromInput.value = '';
    inToInput.value = '';
    inSearchInput.value = '';
    syncIncomingFiltersFromInputs();
    incomingPage = 1;
    lastIncomingSig = '';
    void loadIncomingTasks(false).then(() => incomingPoller.reschedule());
  });
  inPrevBtn.addEventListener('click', () => {
    if (incomingPage > 1) {
      incomingPage -= 1;
      lastIncomingSig = '';
      void loadIncomingTasks(false).then(() => incomingPoller.reschedule());
    }
  });
  inNextBtn.addEventListener('click', () => {
    incomingPage += 1;
    lastIncomingSig = '';
    void loadIncomingTasks(false).then(() => incomingPoller.reschedule());
  });

  refreshBtn.addEventListener('click', () => {
    if (activeTab === 'incoming') {
      lastIncomingSig = '';
      void loadIncomingTasks(false).then(() => incomingPoller.reschedule());
    } else {
      lastOutgoingSig = '';
      void loadOutgoingTasks(false).then(() => outgoingPoller.reschedule());
    }
  });

  void loadClients();
  void loadOutgoingTasks(false).then(() => outgoingPoller.start(false));
  incomingPoller.start(false);

  return () => {
    outgoingPoller.stop();
    incomingPoller.stop();
    stopModalPoller();
    dialogEl?.removeEventListener('close', onDialogClose);
    dialogEl?.classList.remove('fn-dialog--wide');
  };
}
