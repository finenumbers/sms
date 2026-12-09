import {
  formatKopeks,
  formatPhoneDisplay,
  type ClientCampaignDto,
  type ClientLedgerTransactionDto,
  type ClientOutgoingMessageDto,
  type PaginatedResponse,
} from '@finenumbers/shared';
import { apiRequest, buildQuery } from '../lib/api';
import {
  escapeHtml,
  formatDateTime,
  openDialog,
  renderBillingBadge,
  renderStatusBadge,
  txTypeLabel,
} from '../lib/dom';
import type { ClientAppContext } from './main';

export function mountDetails(container: HTMLElement, ctx: ClientAppContext): () => void {
  const numbers = ctx.me.numbers;
  let smsPage = 1;
  let ledgerPage = 1;
  const limit = 25;

  container.innerHTML = `
    <div class="fn-page-header">
      <div>
        <h1 class="fn-page-title">Детализация</h1>
        <p class="fn-page-subtitle">История всех отправленных SMS и выписка движения средств по балансу</p>
      </div>
    </div>

    <ot-tabs id="details-tabs">
      <div role="tablist" aria-label="Разделы детализации">
        <button role="tab" type="button" id="tab-history" aria-selected="true" aria-controls="panel-history">
          История SMS
        </button>
        <button role="tab" type="button" id="tab-ledger" aria-selected="false" aria-controls="panel-ledger">
          Движение средств
        </button>
      </div>

      <div role="tabpanel" id="panel-history" aria-labelledby="tab-history">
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
                ${numbers
                  .map(
                    (n) =>
                      `<option value="${escapeHtml(n.phoneNumber)}">${escapeHtml(formatPhoneDisplay(n.phoneNumber))}</option>`,
                  )
                  .join('')}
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
            <table class="fn-table fn-table--compact">
              <thead>
                <tr>
                  <th>Время</th>
                  <th>Тип / Рассылка</th>
                  <th>Отправитель</th>
                  <th>Получатель</th>
                  <th>Текст</th>
                  <th>PDU</th>
                  <th>Статус</th>
                  <th>Финансы</th>
                </tr>
              </thead>
              <tbody id="det-sms-tbody">
                <tr><td colspan="8" class="fn-loading-state">Загрузка истории SMS…</td></tr>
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
            <table class="fn-table fn-table--compact">
              <thead>
                <tr>
                  <th>Дата и время</th>
                  <th>Операция</th>
                  <th>Сумма</th>
                  <th>Баланс после</th>
                  <th>В резерве после</th>
                  <th>Комментарий</th>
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

  const tabHistory = container.querySelector<HTMLButtonElement>('#tab-history')!;
  const tabLedger = container.querySelector<HTMLButtonElement>('#tab-ledger')!;
  const panelHistory = container.querySelector<HTMLElement>('#panel-history')!;
  const panelLedger = container.querySelector<HTMLElement>('#panel-ledger')!;

  const selectTab = (which: 'history' | 'ledger') => {
    const isHistory = which === 'history';
    tabHistory.setAttribute('aria-selected', String(isHistory));
    tabLedger.setAttribute('aria-selected', String(!isHistory));
    panelHistory.hidden = !isHistory;
    panelLedger.hidden = isHistory;
    if (!isHistory) void loadLedger();
  };
  tabHistory.addEventListener('click', () => selectTab('history'));
  tabLedger.addEventListener('click', () => selectTab('ledger'));
  container.querySelector('#details-tabs')?.addEventListener('ot-tab-change', (e) => {
    const detail = (e as CustomEvent<{ index?: number }>).detail;
    if (detail?.index === 1) void loadLedger();
  });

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

  const ledgerTbody = container.querySelector<HTMLElement>('#det-ledger-tbody')!;
  const ledgerRefresh = container.querySelector<HTMLButtonElement>('#ledger-refresh')!;
  const ledgerPagination = container.querySelector<HTMLElement>('#det-ledger-pagination')!;
  const ledgerPageInfo = container.querySelector<HTMLElement>('#det-ledger-page-info')!;
  const ledgerPrev = container.querySelector<HTMLButtonElement>('#det-ledger-prev')!;
  const ledgerNext = container.querySelector<HTMLButtonElement>('#det-ledger-next')!;

  const getSmsFilters = () => ({
    from: fromInput.value,
    to: toInput.value,
    sender: senderSelect.value,
    recipient: recipientInput.value.trim(),
    status: statusSelect.value,
    campaignId: campaignSelect.value,
  });

  const updateExportLinks = () => {
    const f = getSmsFilters();
    exportXlsxLink.href = `/api/client/details/export${buildQuery({ ...f, format: 'xlsx' })}`;
    exportCsvLink.href = `/api/client/details/export${buildQuery({ ...f, format: 'csv' })}`;
  };

  const loadCampaignOptions = async () => {
    try {
      const res = await apiRequest<PaginatedResponse<ClientCampaignDto>>(
        `/api/client/campaigns${buildQuery({ page: 1, limit: 50 })}`,
      );
      const opts = res.items
        .map((c) => `<option value="${c.id}">#${c.id} — ${escapeHtml(c.name)}</option>`)
        .join('');
      campaignSelect.innerHTML = `<option value="">Все (одиночные и рассылки)</option>${opts}`;
    } catch {
      // Non-fatal
    }
  };

  const loadSmsHistory = async () => {
    updateExportLinks();
    try {
      const res = await apiRequest<PaginatedResponse<ClientOutgoingMessageDto>>(
        `/api/client/outgoing${buildQuery({ ...getSmsFilters(), page: smsPage, limit })}`,
      );

      if (res.items.length === 0) {
        smsTbody.innerHTML = `<tr><td colspan="8" class="fn-empty-state">Сообщения не найдены</td></tr>`;
        smsPagination.hidden = true;
        return;
      }

      smsTbody.innerHTML = res.items
        .map((msg) => {
          const pdu = msg.actualPdu ?? msg.estimatedPdu;
          const typeLabel = msg.campaignName ? `Рассылка: ${msg.campaignName}` : 'Одиночное SMS';
          return `
            <tr>
              <td class="tabular" style="white-space:nowrap">${escapeHtml(formatDateTime(msg.createdAt))}</td>
              <td class="fn-col-campaign">${escapeHtml(typeLabel)}</td>
              <td class="tabular" style="white-space:nowrap">${escapeHtml(formatPhoneDisplay(msg.senderNumber))}</td>
              <td class="tabular" style="white-space:nowrap">${escapeHtml(formatPhoneDisplay(msg.recipientNumber))}</td>
              <td>
                <div class="fn-text-preview fn-text-clickable" data-det-msg="${escapeHtml(msg.id)}" title="Показать полный текст">${escapeHtml(msg.text)}</div>
              </td>
              <td class="tabular">${pdu}</td>
              <td>${renderStatusBadge(msg.status)}</td>
              <td class="tabular fn-col-finance">${renderBillingBadge(msg.billingStatus, msg.heldKopeks, msg.chargedKopeks)}</td>
            </tr>
          `;
        })
        .join('');

      smsTbody.querySelectorAll<HTMLElement>('[data-det-msg]').forEach((el) => {
        el.addEventListener('click', () => {
          const found = res.items.find((i) => i.id === el.dataset.detMsg);
          if (!found) return;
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
        });
      });

      const totalPages = Math.max(1, Math.ceil(res.total / res.limit));
      smsPagination.hidden = res.total <= res.limit && smsPage === 1;
      smsPageInfo.textContent = `Показано ${res.items.length} из ${res.total} · Стр. ${res.page} / ${totalPages}`;
      smsPrev.disabled = res.page <= 1;
      smsNext.disabled = res.page >= totalPages;
    } catch (err) {
      smsTbody.innerHTML = `<tr><td colspan="8" class="fn-empty-state">Ошибка загрузки истории SMS</td></tr>`;
      console.error(err);
    }
  };

  const loadLedger = async () => {
    try {
      const res = await apiRequest<PaginatedResponse<ClientLedgerTransactionDto>>(
        `/api/client/ledger${buildQuery({ page: ledgerPage, limit })}`,
      );
      if (res.items.length === 0) {
        ledgerTbody.innerHTML = `<tr><td colspan="6" class="fn-empty-state">Операций по балансу пока нет</td></tr>`;
        ledgerPagination.hidden = true;
        return;
      }

      ledgerTbody.innerHTML = res.items
        .map((tx) => {
          const isPositive = tx.txType === 'topup' || (tx.txType === 'adjustment' && tx.amountKopeks > 0);
          const isCapture = tx.txType === 'capture' || (tx.txType === 'adjustment' && tx.amountKopeks < 0);
          const amountClass = isPositive
            ? 'fn-money-pos'
            : isCapture
              ? 'fn-money-neg'
              : 'fn-money-neutral';
          const prefix = tx.amountKopeks > 0 && isPositive ? '+' : '';
          return `
            <tr>
              <td class="tabular" style="white-space:nowrap">${escapeHtml(formatDateTime(tx.createdAt))}</td>
              <td>${escapeHtml(txTypeLabel(tx.txType))}</td>
              <td class="${amountClass}">${prefix}${escapeHtml(formatKopeks(tx.amountKopeks))}</td>
              <td class="tabular">${escapeHtml(formatKopeks(tx.balanceAfterKopeks))}</td>
              <td class="tabular">${escapeHtml(formatKopeks(tx.heldAfterKopeks))}</td>
              <td>${escapeHtml(tx.comment || '—')}</td>
            </tr>
          `;
        })
        .join('');

      const totalPages = Math.max(1, Math.ceil(res.total / res.limit));
      ledgerPagination.hidden = res.total <= res.limit && ledgerPage === 1;
      ledgerPageInfo.textContent = `Показано ${res.items.length} из ${res.total} · Стр. ${res.page} / ${totalPages}`;
      ledgerPrev.disabled = res.page <= 1;
      ledgerNext.disabled = res.page >= totalPages;
    } catch (err) {
      ledgerTbody.innerHTML = `<tr><td colspan="6" class="fn-empty-state">Ошибка загрузки операций</td></tr>`;
      console.error(err);
    }
  };

  applyBtn.addEventListener('click', () => {
    smsPage = 1;
    void loadSmsHistory();
  });
  resetBtn.addEventListener('click', () => {
    fromInput.value = '';
    toInput.value = '';
    senderSelect.value = '';
    recipientInput.value = '';
    statusSelect.value = '';
    campaignSelect.value = '';
    smsPage = 1;
    void loadSmsHistory();
  });
  smsPrev.addEventListener('click', () => {
    if (smsPage > 1) {
      smsPage -= 1;
      void loadSmsHistory();
    }
  });
  smsNext.addEventListener('click', () => {
    smsPage += 1;
    void loadSmsHistory();
  });

  ledgerRefresh.addEventListener('click', () => {
    void loadLedger();
    void ctx.refreshBalance();
  });
  ledgerPrev.addEventListener('click', () => {
    if (ledgerPage > 1) {
      ledgerPage -= 1;
      void loadLedger();
    }
  });
  ledgerNext.addEventListener('click', () => {
    ledgerPage += 1;
    void loadLedger();
  });

  void loadCampaignOptions();
  void loadSmsHistory();

  return () => {};
}
