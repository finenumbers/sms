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
    ['Статус', renderStatusBadge(detail.status)],
    [
      'Флаги провайдера',
      `sent: <strong>${detail.providerSent === null ? '—' : String(detail.providerSent)}</strong> · delivered: <strong>${detail.providerDelivered === null ? '—' : String(detail.providerDelivered)}</strong>`,
    ],
  ];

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
  let page = 1;
  const limit = 30;
  let currentItems: AdminSmsTaskDto[] = [];

  container.innerHTML = `
    <div class="fn-page-header">
      <div>
        <h1 class="fn-page-title">Детализация</h1>
        <p class="fn-page-subtitle">Все задачи отправки и получения SMS. Нажмите на строку для просмотра полных технических данных и неразобранных сообщений</p>
      </div>
      <div class="fn-actions-row">
        <button type="button" class="outline fn-btn-sm" id="adm-det-refresh">Обновить</button>
      </div>
    </div>

    <article class="card">
      <div class="fn-filter-bar">
        <label class="fn-field">
          <span>Направление</span>
          <select id="adm-det-direction">
            <option value="all">Все (отправка и получение)</option>
            <option value="outgoing">Исходящие (отправка)</option>
            <option value="incoming">Входящие (получение)</option>
          </select>
        </label>
        <label class="fn-field">
          <span>Клиент</span>
          <select id="adm-det-client">
            <option value="">Все клиенты</option>
          </select>
        </label>
        <label class="fn-field">
          <span>Статус</span>
          <select id="adm-det-status">
            <option value="">Все статусы</option>
            <option value="queued">В очереди</option>
            <option value="sending">Отправка</option>
            <option value="sent">Отправлено</option>
            <option value="delivered">Доставлено</option>
            <option value="received">Получено</option>
            <option value="failed">Ошибка</option>
            <option value="expired">Истёк срок</option>
          </select>
        </label>
        <label class="fn-field">
          <span>С даты</span>
          <input type="date" id="adm-det-from" />
        </label>
        <label class="fn-field">
          <span>По дату</span>
          <input type="date" id="adm-det-to" />
        </label>
        <label class="fn-field" style="flex:1 1 220px;max-width:340px">
          <span>Поиск (номер, текст, ID, клиент)</span>
          <input type="search" id="adm-det-search" placeholder="+7 (999)…, текст или sms_id" />
        </label>
      </div>

      <div class="fn-actions-row" style="margin-bottom:14px">
        <button type="button" class="fn-btn-dark fn-btn-sm" id="adm-det-apply">Применить</button>
        <button type="button" class="outline fn-btn-sm" id="adm-det-reset">Сбросить</button>
      </div>

      <div class="fn-table-wrap">
        <table class="fn-table fn-table--compact">
          <thead>
            <tr>
              <th>Время</th>
              <th>Тип</th>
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
          <tbody id="adm-det-tbody">
            <tr><td colspan="10" class="fn-loading-state">Загрузка задач SMS…</td></tr>
          </tbody>
        </table>
      </div>

      <div class="fn-pagination" id="adm-det-pagination" hidden>
        <span id="adm-det-page-info"></span>
        <div class="fn-actions-row">
          <button type="button" class="outline fn-btn-sm" id="adm-det-prev">← Назад</button>
          <button type="button" class="outline fn-btn-sm" id="adm-det-next">Вперёд →</button>
        </div>
      </div>
    </article>
  `;

  const dirSelect = container.querySelector<HTMLSelectElement>('#adm-det-direction')!;
  const clientSelect = container.querySelector<HTMLSelectElement>('#adm-det-client')!;
  const statusSelect = container.querySelector<HTMLSelectElement>('#adm-det-status')!;
  const fromInput = container.querySelector<HTMLInputElement>('#adm-det-from')!;
  const toInput = container.querySelector<HTMLInputElement>('#adm-det-to')!;
  const searchInput = container.querySelector<HTMLInputElement>('#adm-det-search')!;
  const applyBtn = container.querySelector<HTMLButtonElement>('#adm-det-apply')!;
  const resetBtn = container.querySelector<HTMLButtonElement>('#adm-det-reset')!;
  const refreshBtn = container.querySelector<HTMLButtonElement>('#adm-det-refresh')!;
  const tbody = container.querySelector<HTMLElement>('#adm-det-tbody')!;
  const pagination = container.querySelector<HTMLElement>('#adm-det-pagination')!;
  const pageInfo = container.querySelector<HTMLElement>('#adm-det-page-info')!;
  const prevBtn = container.querySelector<HTMLButtonElement>('#adm-det-prev')!;
  const nextBtn = container.querySelector<HTMLButtonElement>('#adm-det-next')!;

  const dialogEl = document.getElementById('admin-dialog') as HTMLDialogElement | null;
  let modalPoller: AutoRefreshController | null = null;
  let lastTableSig = '';
  let tableReqSeq = 0;
  let appliedFilters = {
    direction: 'all',
    clientId: '',
    status: '',
    from: '',
    to: '',
    search: '',
  };

  const syncFiltersFromInputs = () => {
    appliedFilters = {
      direction: dirSelect.value,
      clientId: clientSelect.value,
      status: statusSelect.value,
      from: fromInput.value,
      to: toInput.value,
      search: searchInput.value.trim(),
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
          void loadTasks(true);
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
      const prevVal = clientSelect.value;
      clientSelect.innerHTML = `<option value="">Все клиенты</option>${list
        .map((c) => `<option value="${c.id}">${escapeHtml(c.companyName)}</option>`)
        .join('')}`;
      if (prevVal) clientSelect.value = prevVal;
    } catch {
      // Non-fatal
    }
  };

  const loadTasks = async (isBackground = false) => {
    const seq = ++tableReqSeq;
    try {
      const qs = buildQuery({
        direction: appliedFilters.direction !== 'all' ? appliedFilters.direction : undefined,
        clientId: appliedFilters.clientId || undefined,
        status: appliedFilters.status || undefined,
        from: appliedFilters.from || undefined,
        to: appliedFilters.to || undefined,
        search: appliedFilters.search || undefined,
        page,
        limit,
      });

      const res = await apiRequest<PaginatedResponse<AdminSmsTaskDto>>(`/api/admin/details${qs}`);
      if (seq !== tableReqSeq) return;

      currentItems = res.items;
      const nextSig = JSON.stringify({
        total: res.total,
        page: res.page,
        items: res.items.map((t) => [
          t.kind,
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

      if (nextSig === lastTableSig && lastTableSig !== '') {
        return;
      }
      lastTableSig = nextSig;

      if (res.items.length === 0) {
        tbody.innerHTML = `<tr><td colspan="10" class="fn-empty-state">Задач отправки и получения SMS не найдено</td></tr>`;
        pagination.hidden = true;
        return;
      }

      tbody.innerHTML = res.items
        .map((t, idx) => {
          const dirBadge =
            t.kind === 'outgoing'
              ? `<span class="fn-dir-tag is-out">↗ Исх.</span>`
              : `<span class="fn-dir-tag is-in">↙ Вх.</span>`;
          const financeHtml =
            t.kind === 'outgoing' && t.billingStatus
              ? `<div>${t.pdu} PDU</div><div>${renderBillingBadge(t.billingStatus, t.heldKopeks, t.chargedKopeks)}</div>`
              : `<div>${t.pdu} PDU</div><div class="fn-money-muted">0,00 ₽</div>`;
          const extraMark = t.hasUndocumentedData
            ? `<div class="fn-field-hint" style="color:var(--fn-warning);font-weight:600">Есть неразобранные поля</div>`
            : '';
          const errMark =
            t.providerErrorRaw && t.status === 'failed'
              ? `<div class="fn-field-hint" style="color:var(--fn-danger);max-width:220px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis" title="${escapeHtml(t.providerErrorRaw)}">${escapeHtml(t.providerErrorRaw)}</div>`
              : '';

          return `
            <tr class="fn-row-clickable" data-task-idx="${idx}" tabindex="0" title="Нажмите для подробной информации по процедуре">
              <td class="tabular" style="white-space:nowrap">${escapeHtml(formatDateTime(t.createdAt))}</td>
              <td style="white-space:nowrap">${dirBadge}</td>
              <td class="fn-col-campaign">
                <div style="font-weight:500">${escapeHtml(t.clientCompanyName)}</div>
                ${t.campaignName ? `<div class="fn-field-hint">Рассылка: ${escapeHtml(t.campaignName)}</div>` : ''}
              </td>
              <td class="tabular" style="white-space:nowrap">${escapeHtml(formatPhoneDisplay(t.senderNumber))}</td>
              <td class="tabular" style="white-space:nowrap">${escapeHtml(formatPhoneDisplay(t.recipientNumber))}</td>
              <td class="fn-col-carrier">${renderCarrierCell(t.recipientOperator, t.recipientGar, {
                direction: t.kind === 'outgoing' ? normalizePhone(t.recipientNumber).direction : null,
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

      tbody.querySelectorAll<HTMLTableRowElement>('[data-task-idx]').forEach((tr) => {
        const trigger = () => {
          const idx = Number(tr.dataset.taskIdx);
          const task = currentItems[idx];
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

      const totalPages = Math.max(1, Math.ceil(res.total / res.limit));
      pagination.hidden = res.total <= res.limit && page === 1;
      pageInfo.textContent = `Показано ${res.items.length} из ${res.total} · Стр. ${res.page} / ${totalPages}`;
      prevBtn.disabled = res.page <= 1;
      nextBtn.disabled = res.page >= totalPages;
    } catch (err) {
      if (!isBackground && lastTableSig === '') {
        tbody.innerHTML = `<tr><td colspan="10" class="fn-empty-state">Не удалось загрузить детализацию SMS</td></tr>`;
      }
      console.error(err);
      if (isBackground) throw err;
    }
  };

  const tablePoller = createAutoRefresh({
    task: (isBackground) => loadTasks(isBackground),
    fastIntervalMs: 4_000,
    idleIntervalMs: 12_000,
    isHot: () => currentItems.some((t) => isPendingTask(t)),
  });

  applyBtn.addEventListener('click', () => {
    syncFiltersFromInputs();
    page = 1;
    lastTableSig = '';
    void loadTasks(false).then(() => tablePoller.reschedule());
  });
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      syncFiltersFromInputs();
      page = 1;
      lastTableSig = '';
      void loadTasks(false).then(() => tablePoller.reschedule());
    }
  });
  resetBtn.addEventListener('click', () => {
    dirSelect.value = 'all';
    clientSelect.value = '';
    statusSelect.value = '';
    fromInput.value = '';
    toInput.value = '';
    searchInput.value = '';
    syncFiltersFromInputs();
    page = 1;
    lastTableSig = '';
    void loadTasks(false).then(() => tablePoller.reschedule());
  });
  refreshBtn.addEventListener('click', () => {
    lastTableSig = '';
    void loadTasks(false).then(() => tablePoller.reschedule());
  });
  prevBtn.addEventListener('click', () => {
    if (page > 1) {
      page -= 1;
      lastTableSig = '';
      void loadTasks(false).then(() => tablePoller.reschedule());
    }
  });
  nextBtn.addEventListener('click', () => {
    page += 1;
    lastTableSig = '';
    void loadTasks(false).then(() => tablePoller.reschedule());
  });

  void loadClients();
  void loadTasks(false).then(() => tablePoller.start(false));

  return () => {
    tablePoller.stop();
    stopModalPoller();
    dialogEl?.removeEventListener('close', onDialogClose);
    dialogEl?.classList.remove('fn-dialog--wide');
  };
}
