import {
  analyzeSmsText,
  calculateSmsCostKopeks,
  formatKopeks,
  formatPhoneDisplay,
  hasTemplateVariables,
  normalizePhone,
  type ClientOutgoingMessageDto,
  type PaginatedResponse,
  type PhoneCarrierInfoDto,
  type SendSingleSmsResponse,
} from '@finenumbers/shared';
import { apiRequest, ApiError, buildQuery } from '../lib/api';
import { createAutoRefresh } from '../lib/auto-refresh';
import {
  escapeHtml,
  formatDateTime,
  openDialog,
  renderBillingBadge,
  renderCarrierCell,
  renderStatusBadge,
  showToast,
} from '../lib/dom';
import type { ClientAppContext } from './main';

export function mountOutgoingSingle(container: HTMLElement, ctx: ClientAppContext): () => void {
  const { me } = ctx;
  const numbers = me.numbers;
  const hasSingleNumber = numbers.length === 1;
  const hasNoNumbers = numbers.length === 0;

  const senderOptionsHtml = hasNoNumbers
    ? `<option value="">Нет назначенных номеров</option>`
    : numbers
        .map(
          (n) =>
            `<option value="${escapeHtml(n.phoneNumber)}">${escapeHtml(formatPhoneDisplay(n.phoneNumber))}${
              n.smsDomOut ? '' : ' (исходящие отключены)'
            }</option>`,
        )
        .join('');

  container.innerHTML = `
    <div class="fn-form-stack">
      ${
        hasNoNumbers
          ? `<div class="fn-alert" data-variant="warning">К вашему аккаунту ещё не привязан ни один номер отправителя. Обратитесь к администратору.</div>`
          : ''
      }

      <article class="card">
        <form id="single-sms-form" class="fn-form-stack" novalidate>
          <div class="fn-form-grid-2">
            <label class="fn-field">
              <span>От</span>
              <select id="single-sender" name="senderNumber" ${hasNoNumbers ? 'disabled' : ''}>
                ${hasSingleNumber || hasNoNumbers ? '' : '<option value="">выберите номер</option>'}
                ${senderOptionsHtml}
              </select>
            </label>

            <label class="fn-field">
              <span>Кому</span>
              <input
                type="text"
                id="single-recipient"
                name="recipientNumber"
                placeholder="+7 (999) 123-45-67"
                autocomplete="off"
              />
              <span class="fn-field-hint" id="single-recipient-hint"></span>
            </label>
          </div>

          <label class="fn-field">
            <span>Текст</span>
            <textarea
              id="single-text"
              name="text"
              rows="4"
              placeholder="Введите текст SMS-сообщения…"
            ></textarea>
          </label>

          <div id="single-vars-warning" class="fn-alert" data-variant="warning" hidden>
            Переменные <code>{{...}}</code> не подставляются в одиночном SMS — они работают только во вкладке «Групповая рассылка (XLSX)». Текст будет отправлен буквально как введён.
          </div>

          <div class="fn-calc-strip" id="single-calc-strip">
            <span class="fn-calc-item">Символов: <strong id="calc-chars">0</strong></span>
            <span class="fn-calc-item">Кодировка: <strong id="calc-encoding">Латиница (GSM-7)</strong></span>
            <span class="fn-calc-item">Сегментов (PDU): <strong id="calc-pdu">0</strong></span>
            <span class="fn-calc-item">Осталось в сегменте: <strong id="calc-rem">160</strong></span>
            <span class="fn-calc-cost" id="calc-cost">К резервированию: 0,00 ₽</span>
          </div>

          <div class="fn-calc-strip fn-carrier-strip" id="single-carrier-strip">
            <span class="fn-calc-item">Оператор связи: <strong id="single-carrier-op">—</strong></span>
            <span class="fn-calc-item">ГАР: <strong id="single-carrier-gar">—</strong></span>
          </div>

          <div id="single-balance-warning" class="fn-alert" data-variant="danger" hidden></div>

          <div class="fn-actions-row">
            <button type="submit" class="fn-btn-yellow" id="single-send-btn" ${hasNoNumbers ? 'disabled' : ''}>
              Отправить
            </button>
            <span class="fn-field-hint">
              Тариф «${escapeHtml(me.client.tariff.name)}»: ${escapeHtml(formatKopeks(me.client.tariff.priceRuKopeks))} / PDU (РФ)${
                me.client.tariff.allowIntl && me.client.tariff.priceIntlKopeks != null
                  ? `, ${escapeHtml(formatKopeks(me.client.tariff.priceIntlKopeks))} / PDU (межд.)`
                  : ''
              }
            </span>
          </div>
        </form>
      </article>

      <article class="card">
        <div class="fn-card-header">
          <div>
            <h2 class="fn-card-title">Последние исходящие SMS</h2>
            <p class="fn-card-desc">Статусы доставки и списания обновляются автоматически</p>
          </div>
          <button type="button" class="outline fn-btn-sm" id="single-refresh-btn">Обновить</button>
        </div>

        <div class="fn-table-wrap">
          <table class="fn-table">
            <thead>
              <tr>
                <th>Время</th>
                <th>Отправитель</th>
                <th>Получатель</th>
                <th>Оператор связи</th>
                <th>Статус</th>
                <th>PDU / Сумма</th>
                <th>Текст</th>
              </tr>
            </thead>
            <tbody id="single-recent-tbody">
              <tr><td colspan="7" class="fn-loading-state">Загрузка…</td></tr>
            </tbody>
          </table>
        </div>
      </article>
    </div>
  `;

  const form = container.querySelector<HTMLFormElement>('#single-sms-form')!;
  const senderSelect = container.querySelector<HTMLSelectElement>('#single-sender')!;
  const recipientInput = container.querySelector<HTMLInputElement>('#single-recipient')!;
  const recipientHint = container.querySelector<HTMLElement>('#single-recipient-hint')!;
  const textArea = container.querySelector<HTMLTextAreaElement>('#single-text')!;
  const varsWarning = container.querySelector<HTMLElement>('#single-vars-warning')!;
  const balanceWarning = container.querySelector<HTMLElement>('#single-balance-warning')!;
  const sendBtn = container.querySelector<HTMLButtonElement>('#single-send-btn')!;
  const calcChars = container.querySelector<HTMLElement>('#calc-chars')!;
  const calcEncoding = container.querySelector<HTMLElement>('#calc-encoding')!;
  const calcPdu = container.querySelector<HTMLElement>('#calc-pdu')!;
  const calcRem = container.querySelector<HTMLElement>('#calc-rem')!;
  const calcCost = container.querySelector<HTMLElement>('#calc-cost')!;
  const carrierOpEl = container.querySelector<HTMLElement>('#single-carrier-op')!;
  const carrierGarEl = container.querySelector<HTMLElement>('#single-carrier-gar')!;
  const recentTbody = container.querySelector<HTMLElement>('#single-recent-tbody')!;
  const refreshBtn = container.querySelector<HTMLButtonElement>('#single-refresh-btn')!;

  if (hasSingleNumber) {
    senderSelect.value = numbers[0].phoneNumber;
  }

  let isSubmitting = false;
  let latestItems: ClientOutgoingMessageDto[] = [];
  let lastSignature = '';
  let requestSeq = 0;
  let openDialogMsgId: string | null = null;

  const carrierCache = new Map<string, PhoneCarrierInfoDto>();
  let carrierTimer: number | null = null;
  let carrierAbort: AbortController | null = null;
  let carrierLookupSeq = 0;
  let lastCarrierLookupPhone = '';

  const setCarrierDisplay = (op: string, gar: string) => {
    carrierOpEl.textContent = op;
    carrierGarEl.textContent = gar;
  };

  const cancelCarrierLookup = () => {
    if (carrierTimer !== null) {
      window.clearTimeout(carrierTimer);
      carrierTimer = null;
    }
    if (carrierAbort) {
      carrierAbort.abort();
      carrierAbort = null;
    }
  };

  const scheduleCarrierLookup = (normalized: string | null, direction: 'ru' | 'intl' | null) => {
    if (!normalized || !direction) {
      cancelCarrierLookup();
      lastCarrierLookupPhone = '';
      setCarrierDisplay('—', '—');
      return;
    }

    if (direction === 'intl') {
      cancelCarrierLookup();
      lastCarrierLookupPhone = normalized;
      setCarrierDisplay('Международный', '—');
      return;
    }

    const cached = carrierCache.get(normalized);
    if (cached) {
      cancelCarrierLookup();
      lastCarrierLookupPhone = normalized;
      setCarrierDisplay(
        cached.found && cached.operator ? cached.operator : 'Не определён',
        cached.found && cached.garTerritory ? cached.garTerritory : '—',
      );
      return;
    }

    if (lastCarrierLookupPhone === normalized && (carrierTimer !== null || carrierAbort !== null)) {
      return;
    }

    cancelCarrierLookup();
    lastCarrierLookupPhone = normalized;
    const seq = ++carrierLookupSeq;
    setCarrierDisplay('Определение…', '—');

    carrierTimer = window.setTimeout(async () => {
      carrierTimer = null;
      const controller = new AbortController();
      carrierAbort = controller;
      try {
        const info = await apiRequest<PhoneCarrierInfoDto>(
          `/api/client/phone-info${buildQuery({ phone: normalized })}`,
          { signal: controller.signal },
        );
        if (seq !== carrierLookupSeq) return;
        carrierCache.set(normalized, info);
        setCarrierDisplay(
          info.found && info.operator ? info.operator : 'Не определён',
          info.found && info.garTerritory ? info.garTerritory : '—',
        );
      } catch (err) {
        if (controller.signal.aborted || seq !== carrierLookupSeq) return;
        console.error(err);
        setCarrierDisplay('Не определён', '—');
      } finally {
        if (carrierAbort === controller) {
          carrierAbort = null;
        }
      }
    }, 250);
  };

  const dialogEl = document.getElementById('client-dialog') as HTMLDialogElement | null;
  const onDialogClose = () => {
    openDialogMsgId = null;
  };
  dialogEl?.addEventListener('close', onDialogClose);

  const renderMessageModal = (found: ClientOutgoingMessageDto) => {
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
          ${
            found.recipientOperator || found.direction === 'intl'
              ? `<div class="fn-field-hint"><strong>Оператор связи:</strong> ${escapeHtml(
                  found.direction === 'intl'
                    ? 'Международный'
                    : found.recipientOperator || '—',
                )}${found.recipientGar ? ` · <strong>ГАР:</strong> ${escapeHtml(found.recipientGar)}` : ''}</div>`
              : ''
          }
          <pre class="fn-pre-box">${escapeHtml(found.text)}</pre>
          <div class="fn-field-hint">
            Создано: ${escapeHtml(formatDateTime(found.createdAt))}
            ${found.deliveredAt ? ` · Доставлено: ${escapeHtml(formatDateTime(found.deliveredAt))}` : ''}
          </div>
          <div class="fn-field-hint">
            Сегментов: ${found.actualPdu ?? found.estimatedPdu} PDU · ${renderBillingBadge(found.billingStatus, found.heldKopeks, found.chargedKopeks)}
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

  const recalculate = () => {
    const text = textArea.value;
    const recipientRaw = recipientInput.value.trim();
    const analysis = analyzeSmsText(text);

    // Warn if user enters {{variable}} in single SMS
    varsWarning.hidden = !(text.includes('{{') || hasTemplateVariables(text));

    // Validate recipient phone
    let direction: 'ru' | 'intl' = 'ru';
    let phoneError: string | null = null;
    let validNormalized: string | null = null;
    let validDirection: 'ru' | 'intl' | null = null;
    if (recipientRaw.length > 0) {
      const norm = normalizePhone(recipientRaw);
      if (!norm.valid || !norm.normalized || !norm.direction) {
        phoneError = norm.error || 'Некорректный номер получателя';
        recipientHint.textContent = phoneError;
        recipientHint.style.color = 'var(--fn-danger)';
      } else {
        direction = norm.direction;
        validNormalized = norm.normalized;
        validDirection = norm.direction;
        recipientHint.textContent =
          norm.direction === 'ru'
            ? `Нормализовано: ${formatPhoneDisplay(norm.normalized)} (РФ)`
            : `Нормализовано: ${formatPhoneDisplay(norm.normalized)} (Международный)`;
        recipientHint.style.color = 'var(--fn-muted)';
      }
    } else {
      recipientHint.textContent = '';
    }

    scheduleCarrierLookup(validNormalized, validDirection);

    let pricePerPdu = me.client.tariff.priceRuKopeks;
    let directionBlockedMsg: string | null = null;
    if (direction === 'intl') {
      if (!me.client.tariff.allowIntl || me.client.tariff.priceIntlKopeks == null) {
        directionBlockedMsg = 'Международные направления недоступны на вашем тарифе';
      } else {
        pricePerPdu = me.client.tariff.priceIntlKopeks;
      }
    }

    const estimatedCost = calculateSmsCostKopeks(analysis.pduCount, pricePerPdu);
    const available = ctx.me.client.availableKopeks;

    calcChars.textContent = String(analysis.charCount);
    calcEncoding.textContent =
      analysis.encoding === 'UCS-2' ? 'Кириллица / Unicode (UCS-2)' : 'Латиница (GSM-7)';
    calcPdu.textContent = String(analysis.pduCount);
    calcRem.textContent = String(analysis.remainingInSegment);
    calcCost.textContent = `К резервированию: ${formatKopeks(estimatedCost)}`;

    if (directionBlockedMsg) {
      balanceWarning.hidden = false;
      balanceWarning.textContent = directionBlockedMsg;
    } else if (estimatedCost > available) {
      balanceWarning.hidden = false;
      balanceWarning.textContent = `Недостаточно доступных средств: требуется ${formatKopeks(estimatedCost)}, доступно ${formatKopeks(available)}.`;
    } else {
      balanceWarning.hidden = true;
      balanceWarning.textContent = '';
    }

    const canSubmit =
      !isSubmitting &&
      !hasNoNumbers &&
      Boolean(senderSelect.value) &&
      recipientRaw.length > 0 &&
      !phoneError &&
      !directionBlockedMsg &&
      analysis.pduCount > 0 &&
      estimatedCost <= available;

    sendBtn.disabled = !canSubmit;
  };

  senderSelect.addEventListener('change', recalculate);
  recipientInput.addEventListener('input', recalculate);
  textArea.addEventListener('input', recalculate);

  const onBalanceEvent = () => recalculate();
  window.addEventListener('fn:balance-updated', onBalanceEvent);

  const loadRecent = async (isBackground = false) => {
    const seq = ++requestSeq;
    try {
      const res = await apiRequest<PaginatedResponse<ClientOutgoingMessageDto>>(
        `/api/client/outgoing${buildQuery({ page: 1, limit: 15 })}`,
      );
      if (seq !== requestSeq) return;

      latestItems = res.items;
      const nextSignature = JSON.stringify(
        res.items.map((m) => [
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
      );

      if (nextSignature === lastSignature && lastSignature !== '') {
        return;
      }
      const hadPrevious = lastSignature !== '';
      lastSignature = nextSignature;

      if (res.items.length === 0) {
        recentTbody.innerHTML = `<tr><td colspan="7" class="fn-empty-state">Исходящих SMS пока нет</td></tr>`;
        return;
      }

      recentTbody.innerHTML = res.items
        .map((msg) => {
          const pdu = msg.actualPdu ?? msg.estimatedPdu;
          const billingHtml = renderBillingBadge(msg.billingStatus, msg.heldKopeks, msg.chargedKopeks);
          const errHint =
            msg.status === 'failed' && msg.errorMessage
              ? `<div class="fn-field-hint" style="color:var(--fn-danger)">${escapeHtml(msg.errorMessage)}</div>`
              : '';
          return `
            <tr>
              <td class="tabular" style="white-space:nowrap">${escapeHtml(formatDateTime(msg.createdAt))}</td>
              <td class="tabular" style="white-space:nowrap">${escapeHtml(formatPhoneDisplay(msg.senderNumber))}</td>
              <td class="tabular" style="white-space:nowrap">${escapeHtml(formatPhoneDisplay(msg.recipientNumber))}</td>
              <td class="fn-col-carrier">${renderCarrierCell(msg.recipientOperator, msg.recipientGar, { direction: msg.direction })}</td>
              <td>${renderStatusBadge(msg.status)}${errHint}</td>
              <td class="tabular">
                <div>${pdu} PDU</div>
                <div>${billingHtml}</div>
              </td>
              <td>
                <div class="fn-text-preview fn-text-clickable" data-msg-id="${escapeHtml(msg.id)}" title="Нажмите для полного текста">${escapeHtml(msg.text)}</div>
              </td>
            </tr>
          `;
        })
        .join('');

      recentTbody.querySelectorAll<HTMLElement>('[data-msg-id]').forEach((el) => {
        el.addEventListener('click', () => {
          const found = latestItems.find((item) => item.id === el.dataset.msgId);
          if (!found) return;
          openDialogMsgId = found.id;
          renderMessageModal(found);
        });
      });

      if (openDialogMsgId && dialogEl?.open) {
        const updatedOpen = latestItems.find((item) => item.id === openDialogMsgId);
        if (updatedOpen) {
          renderMessageModal(updatedOpen);
        }
      }

      if (isBackground && hadPrevious) {
        void ctx.refreshBalance();
      }
    } catch (err) {
      if (!isBackground && lastSignature === '') {
        recentTbody.innerHTML = `<tr><td colspan="7" class="fn-empty-state">Не удалось загрузить исходящие SMS</td></tr>`;
      }
      console.error(err);
      if (isBackground) throw err;
    }
  };

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    recalculate();
    if (sendBtn.disabled) return;

    const senderNumber = senderSelect.value;
    const recipientNorm = normalizePhone(recipientInput.value.trim());
    const text = textArea.value;

    if (!recipientNorm.valid || !recipientNorm.normalized) {
      showToast(recipientNorm.error || 'Некорректный номер получателя', 'danger');
      return;
    }

    isSubmitting = true;
    sendBtn.disabled = true;
    sendBtn.textContent = 'Отправка…';

    try {
      const res = await apiRequest<SendSingleSmsResponse>('/api/client/outgoing/single', {
        method: 'POST',
        body: {
          senderNumber,
          recipientNumber: recipientNorm.normalized,
          text,
        },
      });
      ctx.updateBalanceUI(res.balance);
      textArea.value = '';
      recipientInput.value = '';
      showToast('SMS принято в отправку', 'success');
      await loadRecent(false);
      poller.reschedule();
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Не удалось отправить SMS';
      showToast(msg, 'danger');
      void ctx.refreshBalance();
    } finally {
      isSubmitting = false;
      sendBtn.textContent = 'Отправить';
      recalculate();
    }
  });

  const poller = createAutoRefresh({
    task: (isBackground) => loadRecent(isBackground),
    fastIntervalMs: 4_000,
    idleIntervalMs: 12_000,
    watchVisibilityEl: container,
    isHot: () =>
      latestItems.some(
        (m) =>
          m.billingStatus === 'held' ||
          m.status === 'queued' ||
          m.status === 'sending' ||
          m.status === 'sent',
      ),
  });

  refreshBtn.addEventListener('click', () => {
    void loadRecent(false).then(() => poller.reschedule());
    void ctx.refreshBalance();
  });

  recalculate();
  void loadRecent(false).then(() => poller.start(false));

  return () => {
    poller.stop();
    cancelCarrierLookup();
    dialogEl?.removeEventListener('close', onDialogClose);
    window.removeEventListener('fn:balance-updated', onBalanceEvent);
  };
}
