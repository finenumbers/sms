import {
  analyzeBulkPhoneColumn,
  analyzeSmsText,
  calculateSmsCostKopeks,
  formatKopeks,
  formatPhoneDisplay,
  renderTemplate,
  type BulkPhoneAnalysisResult,
  type ClientBalanceResponse,
  type ClientCampaignDto,
  type PaginatedResponse,
  type ParsedXlsxResponse,
  type PhoneCarrierInfoDto,
  type PhoneDirection,
} from '@finenumbers/shared';
import { apiRequest, ApiError, buildQuery } from '../lib/api';
import { createAutoRefresh } from '../lib/auto-refresh';
import {
  escapeHtml,
  insertAtCursor,
  renderCarrierCell,
  renderDateTimeCell,
  renderStatusBadge,
  showToast,
} from '../lib/dom';
import { createCursorInfiniteTable } from '../lib/infinite-list';
import type { ClientAppContext } from './main';

interface TemplateSkippedRowInfo {
  rowNum: number;
  phoneRaw: string;
  reason: 'missing_var' | 'empty_text' | 'pdu_limit_exceeded';
  detail: string;
}

interface PreviewRowInfo {
  seqNum: number;
  rowNum: number;
  phone: string;
  direction: PhoneDirection;
  text: string | null;
  encoding: string | null;
  pdu: number | null;
  costKopeks: number | null;
}

const PREVIEW_BATCH_SIZE = 100;

export function mountOutgoingBulk(container: HTMLElement, ctx: ClientAppContext): () => void {
  const { me } = ctx;
  const numbers = me.numbers;
  const hasSingleNumber = numbers.length === 1;
  const hasNoNumbers = numbers.length === 0;

  let parsedFile: ParsedXlsxResponse | null = null;
  let isUploading = false;
  let isLaunching = false;
  let uploadSeq = 0;
  let uploadAbort: AbortController | null = null;
  let templateDebounceTimer: number | null = null;
  let cachedPhoneAnalysis: BulkPhoneAnalysisResult | null = null;
  let cachedPhoneAnalysisKey = '';

  // Cached calculation summary used for lightweight balance-only UI updates
  let lastTotalCostKopeks = 0;
  let lastValidCount = 0;
  let lastPhoneHasBlockingIssues = false;
  let lastBlockingSummary: string | null = null;
  let lastSenderBlockedMsg: string | null = null;
  let lastHasTemplate = false;

  const previewCarrierCache = new Map<string, PhoneCarrierInfoDto>();
  let allPreviews: PreviewRowInfo[] = [];
  let renderedPreviewCount = 0;
  let previewGeneration = 0;
  let previewCarrierQueue: string[] = [];
  const previewCarrierQueuedSet = new Set<string>();
  let previewCarrierInFlight = false;
  let previewLookupTimer: number | null = null;
  let previewLookupAbort: AbortController | null = null;

  const resetPreviewCarrierLookup = () => {
    previewGeneration += 1;
    previewCarrierQueue = [];
    previewCarrierQueuedSet.clear();
    previewCarrierInFlight = false;
    if (previewLookupTimer !== null) {
      window.clearTimeout(previewLookupTimer);
      previewLookupTimer = null;
    }
    if (previewLookupAbort) {
      previewLookupAbort.abort();
      previewLookupAbort = null;
    }
  };

  const applyPreviewCarrierCell = (phone: string, info: PhoneCarrierInfoDto | null) => {
    previewTbody
      .querySelectorAll<HTMLElement>(`[data-preview-carrier-phone="${CSS.escape(phone)}"]`)
      .forEach((cell) => {
        cell.innerHTML = renderCarrierCell(info?.operator, info?.garTerritory, {
          direction: info?.direction ?? null,
        });
      });
  };

  const drainPreviewCarrierQueue = async (gen: number) => {
    if (previewCarrierInFlight || gen !== previewGeneration) return;
    if (previewCarrierQueue.length === 0) return;

    const batch = previewCarrierQueue.splice(0, PREVIEW_BATCH_SIZE);
    for (const phone of batch) {
      previewCarrierQueuedSet.delete(phone);
    }

    previewCarrierInFlight = true;
    const controller = new AbortController();
    previewLookupAbort = controller;

    try {
      const res = await apiRequest<{ items: Record<string, PhoneCarrierInfoDto> }>(
        '/api/client/phone-info/batch',
        {
          method: 'POST',
          body: { phones: batch },
          signal: controller.signal,
        },
      );
      if (gen !== previewGeneration) return;
      for (const phone of batch) {
        const info: PhoneCarrierInfoDto = res.items?.[phone] ?? {
          phone,
          direction: 'ru',
          operator: null,
          garTerritory: null,
          found: false,
        };
        previewCarrierCache.set(phone, info);
        applyPreviewCarrierCell(phone, info);
      }
    } catch (err) {
      if (controller.signal.aborted || gen !== previewGeneration) return;
      console.error(err);
      for (const phone of batch) {
        applyPreviewCarrierCell(phone, null);
      }
    } finally {
      if (previewLookupAbort === controller) {
        previewLookupAbort = null;
      }
      if (gen === previewGeneration) {
        previewCarrierInFlight = false;
        if (previewCarrierQueue.length > 0) {
          void drainPreviewCarrierQueue(gen);
        }
      }
    }
  };

  const enqueuePreviewCarrierLookup = (phones: string[], debounceMs = 150) => {
    let added = 0;
    for (const phone of phones) {
      if (!previewCarrierCache.has(phone) && !previewCarrierQueuedSet.has(phone)) {
        previewCarrierQueuedSet.add(phone);
        previewCarrierQueue.push(phone);
        added += 1;
      }
    }
    if (added === 0 || previewCarrierInFlight) return;

    const gen = previewGeneration;
    if (debounceMs <= 0) {
      if (previewLookupTimer !== null) {
        window.clearTimeout(previewLookupTimer);
        previewLookupTimer = null;
      }
      void drainPreviewCarrierQueue(gen);
      return;
    }

    if (previewLookupTimer !== null) {
      window.clearTimeout(previewLookupTimer);
    }
    previewLookupTimer = window.setTimeout(() => {
      previewLookupTimer = null;
      void drainPreviewCarrierQueue(gen);
    }, debounceMs);
  };

  const senderOptionsHtml = hasNoNumbers
    ? `<option value="">Нет назначенных номеров</option>`
    : numbers
        .map((n) => `<option value="${escapeHtml(n.phoneNumber)}">${escapeHtml(formatPhoneDisplay(n.phoneNumber))}</option>`)
        .join('');

  container.innerHTML = `
    <div class="fn-form-stack">
      <article class="card fn-form-stack">
        <div class="fn-card-header" style="margin-bottom:0">
          <div>
            <h2 class="fn-card-title">Параметры групповой рассылки</h2>
            <p class="fn-card-desc">Загрузите .xlsx файл, выберите колонку номеров и используйте переменные <code>{{name}}</code></p>
          </div>
          <a href="/api/client/campaigns/template.xlsx" class="fn-btn fn-btn-outline fn-btn-sm" download>
            Скачать пример .xlsx
          </a>
        </div>

        <div class="fn-form-grid-2">
          <label class="fn-field">
            <span>От</span>
            <select id="bulk-sender" ${hasNoNumbers ? 'disabled' : ''}>
              ${hasSingleNumber || hasNoNumbers ? '' : '<option value="">выберите номер</option>'}
              ${senderOptionsHtml}
            </select>
          </label>

          <label class="fn-field">
            <span>Название рассылки (необязательно)</span>
            <input type="text" id="bulk-name" placeholder="Например: Подтверждение заказов" />
          </label>
        </div>

        <div id="bulk-dropzone" class="fn-dropzone" tabindex="0" role="button" aria-label="Загрузить XLSX файл">
          <input type="file" id="bulk-file-input" accept=".xlsx" hidden />
          <div class="fn-dropzone-title" id="bulk-dropzone-title">Перетащите .xlsx файл сюда или нажмите для выбора</div>
          <div class="fn-dropzone-sub" id="bulk-dropzone-sub">Первая строка — заголовки колонок (например: phone, name, code). Разрешены только российские DEF-номера (+7 9XX), дубликаты очищаются автоматически</div>
        </div>

        <div id="bulk-editor" class="fn-form-stack" hidden>
          <div class="fn-form-grid-2">
            <label class="fn-field">
              <span>Колонка с номером телефона</span>
              <select id="bulk-phone-col"></select>
            </label>

            <div class="fn-field">
              <span>Переменные из файла (нажмите для вставки в текст)</span>
              <div class="fn-chips-bar" id="bulk-var-chips"></div>
            </div>
          </div>

          <label class="fn-field">
            <span>Шаблон текста SMS</span>
            <textarea
              id="bulk-template"
              rows="4"
              placeholder="Здравствуйте, {{name}}! Ваш код подтверждения: {{code}}"
            ></textarea>
          </label>

          <div id="bulk-phone-summary" class="fn-alert" hidden></div>

          <div id="bulk-blocking-box" hidden>
            <details class="fn-details" open>
              <summary id="bulk-blocking-summary" style="color:var(--fn-danger)"></summary>
              <div id="bulk-blocking-content" style="margin-top:10px;font-size:12.5px"></div>
            </details>
          </div>

          <div id="bulk-duplicates-box" hidden>
            <details class="fn-details">
              <summary id="bulk-duplicates-summary"></summary>
              <div id="bulk-duplicates-content" style="margin-top:10px;font-size:12.5px"></div>
            </details>
          </div>

          <div class="fn-kpi-grid" id="bulk-kpis">
            <div class="fn-kpi-card">
              <div class="fn-kpi-label">Всего строк в файле</div>
              <div class="fn-kpi-value" id="kpi-total">0</div>
            </div>
            <div class="fn-kpi-card">
              <div class="fn-kpi-label">Будет отправлено</div>
              <div class="fn-kpi-value" id="kpi-valid">0</div>
            </div>
            <div class="fn-kpi-card">
              <div class="fn-kpi-label">Пропущено</div>
              <div class="fn-kpi-value" id="kpi-skipped">0</div>
            </div>
            <div class="fn-kpi-card">
              <div class="fn-kpi-label">Всего сегментов (PDU)</div>
              <div class="fn-kpi-value" id="kpi-pdu">0</div>
            </div>
            <div class="fn-kpi-card is-accent" id="kpi-cost-card">
              <div class="fn-kpi-label">Расчётная стоимость</div>
              <div class="fn-kpi-value" id="kpi-cost">0,00 ₽</div>
            </div>
            <div class="fn-kpi-card">
              <div class="fn-kpi-label">Доступно на балансе</div>
              <div class="fn-kpi-value" id="kpi-avail">${escapeHtml(formatKopeks(me.client.availableKopeks))}</div>
            </div>
          </div>

          <div id="bulk-skipped-box" hidden>
            <details class="fn-details">
              <summary id="bulk-skipped-summary">Пропущенные строки</summary>
              <div id="bulk-skipped-content" style="margin-top:10px;font-size:12.5px"></div>
            </details>
          </div>

          <div id="bulk-preview-section" hidden>
            <div class="fn-card-header" style="margin-bottom:8px">
              <h3 class="fn-card-title">Предпросмотр сообщений</h3>
              <span class="fn-field-hint tabular" id="bulk-preview-counter"></span>
            </div>
            <div class="fn-table-wrap fn-preview-table-wrap" id="bulk-preview-table-wrap">
              <table class="fn-table fn-table--fit">
                <thead>
                  <tr>
                    <th>Номер</th>
                    <th>Получатель</th>
                    <th>Оператор связи</th>
                    <th>Кодировка / PDU</th>
                    <th>Стоимость</th>
                    <th class="fn-col-text">Итоговый текст SMS</th>
                  </tr>
                </thead>
                <tbody id="bulk-preview-tbody"></tbody>
              </table>
              <div id="bulk-preview-footer" class="fn-preview-footer" hidden></div>
              <div id="bulk-preview-sentinel" style="height:1px" aria-hidden="true"></div>
            </div>
          </div>

          <div id="bulk-balance-error" class="fn-alert" data-variant="danger" hidden></div>

          <div class="fn-actions-row">
            <button type="button" class="fn-btn-yellow" id="bulk-launch-btn" disabled>
              Запустить рассылку
            </button>
            <button type="button" class="outline" id="bulk-reset-btn">
              Загрузить другой файл
            </button>
          </div>
        </div>
      </article>

      <article class="card">
        <div class="fn-card-header">
          <div>
            <h2 class="fn-card-title">Недавние групповые рассылки</h2>
          </div>
          <button type="button" class="outline fn-btn-sm" id="bulk-campaigns-refresh">Обновить</button>
        </div>
        <div class="fn-table-wrap" id="bulk-campaigns-wrap">
          <table class="fn-table fn-table--fit">
            <thead>
              <tr>
                <th>Дата</th>
                <th>Название</th>
                <th>Отправитель</th>
                <th>Статус</th>
                <th>PDU / Оценка</th>
                <th>Получатели</th>
                <th>Отправлено</th>
                <th>Доставлено</th>
                <th>Ошибка</th>
                <th>Истёк срок</th>
                <th>Источник</th>
                <th class="fn-col-stretch">Отчёт</th>
              </tr>
            </thead>
            <tbody id="bulk-campaigns-tbody">
              <tr><td colspan="12" class="fn-loading-state">Загрузка…</td></tr>
            </tbody>
          </table>
        </div>
      </article>
    </div>
  `;

  const senderSelect = container.querySelector<HTMLSelectElement>('#bulk-sender')!;
  const nameInput = container.querySelector<HTMLInputElement>('#bulk-name')!;
  const dropzone = container.querySelector<HTMLElement>('#bulk-dropzone')!;
  const dropzoneTitle = container.querySelector<HTMLElement>('#bulk-dropzone-title')!;
  const dropzoneSub = container.querySelector<HTMLElement>('#bulk-dropzone-sub')!;
  const fileInput = container.querySelector<HTMLInputElement>('#bulk-file-input')!;
  const editor = container.querySelector<HTMLElement>('#bulk-editor')!;
  const phoneColSelect = container.querySelector<HTMLSelectElement>('#bulk-phone-col')!;
  const varChipsBox = container.querySelector<HTMLElement>('#bulk-var-chips')!;
  const templateTextarea = container.querySelector<HTMLTextAreaElement>('#bulk-template')!;

  const kpiTotal = container.querySelector<HTMLElement>('#kpi-total')!;
  const kpiValid = container.querySelector<HTMLElement>('#kpi-valid')!;
  const kpiSkipped = container.querySelector<HTMLElement>('#kpi-skipped')!;
  const kpiPdu = container.querySelector<HTMLElement>('#kpi-pdu')!;
  const kpiCost = container.querySelector<HTMLElement>('#kpi-cost')!;
  const kpiCostCard = container.querySelector<HTMLElement>('#kpi-cost-card')!;
  const kpiAvail = container.querySelector<HTMLElement>('#kpi-avail')!;

  const phoneSummaryEl = container.querySelector<HTMLElement>('#bulk-phone-summary')!;
  const blockingBox = container.querySelector<HTMLElement>('#bulk-blocking-box')!;
  const blockingSummary = container.querySelector<HTMLElement>('#bulk-blocking-summary')!;
  const blockingContent = container.querySelector<HTMLElement>('#bulk-blocking-content')!;
  const duplicatesBox = container.querySelector<HTMLElement>('#bulk-duplicates-box')!;
  const duplicatesSummary = container.querySelector<HTMLElement>('#bulk-duplicates-summary')!;
  const duplicatesContent = container.querySelector<HTMLElement>('#bulk-duplicates-content')!;

  const skippedBox = container.querySelector<HTMLElement>('#bulk-skipped-box')!;
  const skippedSummary = container.querySelector<HTMLElement>('#bulk-skipped-summary')!;
  const skippedContent = container.querySelector<HTMLElement>('#bulk-skipped-content')!;

  const previewSection = container.querySelector<HTMLElement>('#bulk-preview-section')!;
  const previewCounter = container.querySelector<HTMLElement>('#bulk-preview-counter')!;
  const previewTableWrap = container.querySelector<HTMLElement>('#bulk-preview-table-wrap')!;
  const previewTbody = container.querySelector<HTMLElement>('#bulk-preview-tbody')!;
  const previewFooter = container.querySelector<HTMLElement>('#bulk-preview-footer')!;
  const previewSentinel = container.querySelector<HTMLElement>('#bulk-preview-sentinel')!;
  const balanceError = container.querySelector<HTMLElement>('#bulk-balance-error')!;
  const launchBtn = container.querySelector<HTMLButtonElement>('#bulk-launch-btn')!;
  const resetBtn = container.querySelector<HTMLButtonElement>('#bulk-reset-btn')!;

  const campaignsTableWrap = container.querySelector<HTMLElement>('#bulk-campaigns-wrap')!;
  const campaignsTbody = container.querySelector<HTMLElement>('#bulk-campaigns-tbody')!;
  const campaignsRefresh = container.querySelector<HTMLButtonElement>('#bulk-campaigns-refresh')!;

  if (hasSingleNumber) {
    senderSelect.value = numbers[0].phoneNumber;
  }

  const renderPreviewBatchHtml = (batch: PreviewRowInfo[], pendingPhones: string[]): string =>
    batch
      .map((row) => {
        const cached = previewCarrierCache.get(row.phone);
        let carrierHtml: string;
        if (cached) {
          carrierHtml = renderCarrierCell(cached.operator, cached.garTerritory, {
            direction: 'ru',
          });
        } else {
          pendingPhones.push(row.phone);
          carrierHtml = renderCarrierCell(null, null, { loading: true });
        }
        const textHtml =
          row.text !== null
            ? escapeHtml(row.text)
            : '<span class="fn-field-hint">Введите шаблон текста…</span>';
        const pduHtml =
          row.encoding && row.pdu !== null ? `${escapeHtml(row.encoding)} · ${row.pdu} PDU` : '—';
        const costHtml =
          row.costKopeks !== null ? escapeHtml(formatKopeks(row.costKopeks)) : '—';
        return `
          <tr>
            <td class="tabular">${row.seqNum}</td>
            <td class="tabular fn-phone-primary">${escapeHtml(formatPhoneDisplay(row.phone))}</td>
            <td class="fn-col-carrier" data-preview-carrier-phone="${escapeHtml(row.phone)}">${carrierHtml}</td>
            <td class="tabular" data-preview-pdu>${pduHtml}</td>
            <td class="tabular" style="font-weight:600" data-preview-cost>${costHtml}</td>
            <td class="fn-col-text fn-col-text--wrap" data-preview-text>${textHtml}</td>
          </tr>
        `;
      })
      .join('');

  const updatePreviewFooterAndCounter = () => {
    const total = allPreviews.length;
    previewCounter.textContent =
      total > PREVIEW_BATCH_SIZE
        ? `Показано ${renderedPreviewCount.toLocaleString('ru-RU')} из ${total.toLocaleString('ru-RU')}`
        : `Всего номеров: ${total.toLocaleString('ru-RU')}`;

    const remaining = total - renderedPreviewCount;
    if (remaining > 0) {
      const nextStep = Math.min(PREVIEW_BATCH_SIZE, remaining);
      previewFooter.hidden = false;
      previewFooter.textContent = `Прокрутите вниз для подгрузки следующих ${nextStep} номеров (осталось ${remaining.toLocaleString('ru-RU')})`;
    } else if (total > PREVIEW_BATCH_SIZE) {
      previewFooter.hidden = false;
      previewFooter.textContent = `Загружены все ${total.toLocaleString('ru-RU')} номеров`;
    } else {
      previewFooter.hidden = true;
      previewFooter.textContent = '';
    }
  };

  const appendNextPreviewBatch = (debounceMs = 0) => {
    if (renderedPreviewCount >= allPreviews.length) return;
    const batch = allPreviews.slice(renderedPreviewCount, renderedPreviewCount + PREVIEW_BATCH_SIZE);
    if (batch.length === 0) return;

    const pendingPhones: string[] = [];
    previewTbody.insertAdjacentHTML('beforeend', renderPreviewBatchHtml(batch, pendingPhones));
    renderedPreviewCount += batch.length;
    updatePreviewFooterAndCounter();

    if (pendingPhones.length > 0) {
      enqueuePreviewCarrierLookup(pendingPhones, debounceMs);
    }
  };

  const previewObserver = new IntersectionObserver(
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        appendNextPreviewBatch(0);
      }
    },
    {
      root: previewTableWrap,
      rootMargin: '240px 0px',
    },
  );
  previewObserver.observe(previewSentinel);

  const onPreviewScroll = () => {
    if (renderedPreviewCount >= allPreviews.length) return;
    if (
      previewTableWrap.scrollTop + previewTableWrap.clientHeight >=
      previewTableWrap.scrollHeight - 240
    ) {
      appendNextPreviewBatch(0);
    }
  };
  previewTableWrap.addEventListener('scroll', onPreviewScroll, { passive: true });

  const renderVariableChips = () => {
    if (!parsedFile) return;
    const phoneCol = phoneColSelect.value;
    const otherCols = parsedFile.columns.filter((c) => c !== phoneCol);
    if (otherCols.length === 0) {
      varChipsBox.innerHTML = `<span class="fn-field-hint">В файле нет дополнительных колонок</span>`;
      return;
    }
    varChipsBox.innerHTML = otherCols
      .map(
        (col) =>
          `<button type="button" class="fn-var-chip" data-var="${escapeHtml(col)}">{{${escapeHtml(col)}}}</button>`,
      )
      .join('');

    varChipsBox.querySelectorAll<HTMLButtonElement>('[data-var]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const varName = btn.dataset.var ?? '';
        insertAtCursor(templateTextarea, `{{${varName}}}`);
      });
    });
  };

  const clearTemplateDebounce = () => {
    if (templateDebounceTimer !== null) {
      window.clearTimeout(templateDebounceTimer);
      templateDebounceTimer = null;
    }
  };

  const updateBalanceAvailability = () => {
    const available = ctx.me.client.availableKopeks;
    kpiAvail.textContent = formatKopeks(available);

    if (!parsedFile) {
      kpiCostCard.classList.remove('is-danger');
      kpiCostCard.classList.add('is-accent');
      balanceError.hidden = true;
      balanceError.textContent = '';
      launchBtn.disabled = true;
      return;
    }

    const insufficient = !lastPhoneHasBlockingIssues && lastTotalCostKopeks > available;
    kpiCostCard.classList.toggle('is-danger', insufficient);
    kpiCostCard.classList.toggle('is-accent', !insufficient);

    if (lastPhoneHasBlockingIssues) {
      balanceError.hidden = false;
      balanceError.textContent =
        lastBlockingSummary ??
        'Запуск рассылки заблокирован: в файле есть номера, которые нельзя нормализовать в российские DEF-номера (+7 9XX XXX-XX-XX).';
    } else if (lastSenderBlockedMsg) {
      balanceError.hidden = false;
      balanceError.textContent = lastSenderBlockedMsg;
    } else if (insufficient) {
      balanceError.hidden = false;
      balanceError.textContent = `Недостаточно доступных средств для рассылки: требуется ${formatKopeks(lastTotalCostKopeks)}, доступно ${formatKopeks(available)}.`;
    } else {
      balanceError.hidden = true;
      balanceError.textContent = '';
    }

    launchBtn.disabled =
      isUploading ||
      isLaunching ||
      hasNoNumbers ||
      !senderSelect.value ||
      lastPhoneHasBlockingIssues ||
      Boolean(lastSenderBlockedMsg) ||
      !lastHasTemplate ||
      lastValidCount === 0 ||
      insufficient;
  };

  const ensurePhoneAnalysis = (file: ParsedXlsxResponse, phoneCol: string): BulkPhoneAnalysisResult => {
    const cacheKey = `${file.uploadId}\0${phoneCol}`;
    if (cachedPhoneAnalysis && cachedPhoneAnalysisKey === cacheKey) {
      return cachedPhoneAnalysis;
    }

    const phoneAnalysis = analyzeBulkPhoneColumn(file.rows, phoneCol, file.rowNumbers);
    cachedPhoneAnalysis = phoneAnalysis;
    cachedPhoneAnalysisKey = cacheKey;

    const emptyRowsRemoved = file.emptyRowsRemoved ?? 0;

    // 1. Phone validation & deduplication summary banner
    const summaryStats: string[] = [
      `строк в файле: ${phoneAnalysis.totalRows}`,
      `уникальных DEF-номеров: ${phoneAnalysis.uniqueValidRows.length}`,
      `очищено дубликатов: ${phoneAnalysis.duplicates.length}`,
    ];
    if (emptyRowsRemoved > 0) {
      summaryStats.push(`пустых строк удалено: ${emptyRowsRemoved}`);
    }

    phoneSummaryEl.hidden = false;
    if (phoneAnalysis.hasBlockingIssues) {
      phoneSummaryEl.dataset.variant = 'danger';
      phoneSummaryEl.innerHTML = `
        <strong>${escapeHtml(phoneAnalysis.blockingSummary ?? 'Обнаружены некорректные или не-DEF номера')}</strong>
        <div class="fn-field-hint" style="margin-top:4px;color:inherit">
          Сводка проверки файла: ${escapeHtml(summaryStats.join(' · '))} · проблемных номеров: ${phoneAnalysis.issues.length}.
        </div>
      `;

      blockingBox.hidden = false;
      const reasonParts: string[] = [];
      if (phoneAnalysis.notDefCount > 0) {
        reasonParts.push(`не DEF-номера РФ: ${phoneAnalysis.notDefCount}`);
      }
      if (phoneAnalysis.notRussianCount > 0) {
        reasonParts.push(`международные/нероссийские: ${phoneAnalysis.notRussianCount}`);
      }
      if (phoneAnalysis.invalidFormatCount > 0) {
        reasonParts.push(`не удалось нормализовать: ${phoneAnalysis.invalidFormatCount}`);
      }
      blockingSummary.textContent = `Блокирующие ошибки номеров: ${phoneAnalysis.issues.length} (${reasonParts.join(', ')})`;

      const issueSample = phoneAnalysis.issues.slice(0, 30);
      blockingContent.innerHTML = `
        <ul style="margin:0;padding-left:18px;display:flex;flex-direction:column;gap:4px">
          ${issueSample
            .map(
              (item) =>
                `<li>Строка ${item.rowNum} (<code>${escapeHtml(item.rawPhone || 'пусто')}</code>): ${escapeHtml(item.detail)}</li>`,
            )
            .join('')}
        </ul>
        ${
          phoneAnalysis.issues.length > issueSample.length
            ? `<div class="fn-field-hint" style="margin-top:6px">И ещё ${phoneAnalysis.issues.length - issueSample.length} проблемных строк…</div>`
            : ''
        }
      `;
    } else {
      blockingBox.hidden = true;
      if (phoneAnalysis.duplicates.length > 0) {
        phoneSummaryEl.dataset.variant = 'warning';
        phoneSummaryEl.innerHTML = `
          <strong>Проверка DEF пройдена, дубликаты автоматически очищены.</strong>
          <div class="fn-field-hint" style="margin-top:4px;color:inherit">
            Сводка: ${escapeHtml(summaryStats.join(' · '))}. Все номера нормализованы в формат российских DEF-номеров (+7 9XX XXX-XX-XX).
          </div>
        `;
      } else {
        phoneSummaryEl.dataset.variant = 'success';
        phoneSummaryEl.innerHTML = `
          <strong>Проверка DEF пройдена: все ${phoneAnalysis.uniqueValidRows.length} номеров соответствуют российским DEF-номерам (+7 9XX XXX-XX-XX), дубликатов не найдено.</strong>
          ${
            emptyRowsRemoved > 0
              ? `<div class="fn-field-hint" style="margin-top:4px;color:inherit">Очищено пустых строк при загрузке: ${emptyRowsRemoved}.</div>`
              : ''
          }
        `;
      }
    }

    // 2. Cleaned duplicates info block (informational, non-blocking)
    if (phoneAnalysis.duplicates.length > 0) {
      duplicatesBox.hidden = false;
      duplicatesSummary.textContent = `Очищено дубликатов: ${phoneAnalysis.duplicates.length} (лишние записи автоматически исключены, оставлено первое вхождение)`;
      const dupSample = phoneAnalysis.duplicates.slice(0, 30);
      duplicatesContent.innerHTML = `
        <ul style="margin:0;padding-left:18px;display:flex;flex-direction:column;gap:4px">
          ${dupSample
            .map((d) => {
              const formatted = formatPhoneDisplay(d.normalized);
              const rawNote =
                d.rawPhone && d.rawPhone !== formatted ? ` (в файле: ${escapeHtml(d.rawPhone)})` : '';
              return `<li>Строка ${d.rowNum}: ${escapeHtml(formatted)}${rawNote} — дубликат строки ${d.firstRowNum}</li>`;
            })
            .join('')}
        </ul>
        ${
          phoneAnalysis.duplicates.length > dupSample.length
            ? `<div class="fn-field-hint" style="margin-top:6px">И ещё ${phoneAnalysis.duplicates.length - dupSample.length} дубликатов…</div>`
            : ''
        }
      `;
    } else {
      duplicatesBox.hidden = true;
    }

    return phoneAnalysis;
  };

  const patchRenderedPreviewCells = (nextPreviews: PreviewRowInfo[]): boolean => {
    if (renderedPreviewCount === 0 || previewTbody.children.length !== renderedPreviewCount) {
      return false;
    }
    if (nextPreviews.length !== allPreviews.length) {
      return false;
    }
    for (let i = 0; i < renderedPreviewCount; i += 1) {
      if (
        nextPreviews[i].phone !== allPreviews[i].phone ||
        nextPreviews[i].seqNum !== allPreviews[i].seqNum
      ) {
        return false;
      }
    }
    allPreviews = nextPreviews;
    for (let i = 0; i < renderedPreviewCount; i += 1) {
      const tr = previewTbody.children[i] as HTMLElement | undefined;
      if (!tr) return false;
      const row = allPreviews[i];
      const pduCell = tr.querySelector<HTMLElement>('[data-preview-pdu]');
      const costCell = tr.querySelector<HTMLElement>('[data-preview-cost]');
      const textCell = tr.querySelector<HTMLElement>('[data-preview-text]');
      if (!pduCell || !costCell || !textCell) return false;
      pduCell.textContent =
        row.encoding && row.pdu !== null ? `${row.encoding} · ${row.pdu} PDU` : '—';
      costCell.textContent = row.costKopeks !== null ? formatKopeks(row.costKopeks) : '—';
      if (row.text !== null) {
        textCell.textContent = row.text;
      } else {
        textCell.innerHTML = '<span class="fn-field-hint">Введите шаблон текста…</span>';
      }
    }
    updatePreviewFooterAndCounter();
    return true;
  };

  const recalculateAllRows = (options?: { preservePreview?: boolean }) => {
    clearTemplateDebounce();
    const preservePreview = options?.preservePreview === true;
    const available = ctx.me.client.availableKopeks;
    kpiAvail.textContent = formatKopeks(available);

    if (!parsedFile) {
      cachedPhoneAnalysis = null;
      cachedPhoneAnalysisKey = '';
      lastTotalCostKopeks = 0;
      lastValidCount = 0;
      lastPhoneHasBlockingIssues = false;
      lastBlockingSummary = null;
      lastSenderBlockedMsg = null;
      lastHasTemplate = false;
      launchBtn.disabled = true;
      return;
    }

    const phoneCol = phoneColSelect.value;
    const templateText = templateTextarea.value;
    const phoneAnalysis = ensurePhoneAnalysis(parsedFile, phoneCol);

    let validCount = 0;
    let totalPdu = 0;
    let totalCostKopeks = 0;
    const templateSkipped: TemplateSkippedRowInfo[] = [];
    const previews: PreviewRowInfo[] = [];

    const tariff = me.client.tariff;
    const selectedSender = numbers.find((n) => n.phoneNumber === senderSelect.value) ?? null;
    const senderBlockedMsg =
      selectedSender && !selectedSender.smsDomOut
        ? 'Запуск рассылки заблокирован: на выбранном номере отправителя не подключена отправка SMS по РФ.'
        : null;
    const maxSmsPdu = parsedFile.maxSmsPdu ?? 10;
    const hasTemplate = templateText.trim().length > 0;

    // 3. Evaluate template, PDU, cost, and full preview list on cleaned unique DEF rows (only when not blocked)
    if (!phoneAnalysis.hasBlockingIssues && !senderBlockedMsg) {
      if (!hasTemplate) {
        phoneAnalysis.uniqueValidRows.forEach((cleaned, idx) => {
          previews.push({
            seqNum: idx + 1,
            rowNum: cleaned.rowNum,
            phone: cleaned.normalizedPhone,
            direction: 'ru',
            text: null,
            encoding: null,
            pdu: null,
            costKopeks: null,
          });
        });
      } else {
        for (const cleaned of phoneAnalysis.uniqueValidRows) {
          const rendered = renderTemplate(templateText, cleaned.row);
          if (rendered.missingVars.length > 0) {
            templateSkipped.push({
              rowNum: cleaned.rowNum,
              phoneRaw: formatPhoneDisplay(cleaned.normalizedPhone),
              reason: 'missing_var',
              detail: `Пустые переменные: ${rendered.missingVars.map((v) => `{{${v}}}`).join(', ')}`,
            });
            continue;
          }

          const analysis = analyzeSmsText(rendered.text);
          if (analysis.pduCount < 1) {
            templateSkipped.push({
              rowNum: cleaned.rowNum,
              phoneRaw: formatPhoneDisplay(cleaned.normalizedPhone),
              reason: 'empty_text',
              detail: 'Пустой итоговый текст SMS',
            });
            continue;
          }

          if (analysis.pduCount > maxSmsPdu) {
            templateSkipped.push({
              rowNum: cleaned.rowNum,
              phoneRaw: formatPhoneDisplay(cleaned.normalizedPhone),
              reason: 'pdu_limit_exceeded',
              detail: `Превышен лимит сегментов (${analysis.pduCount} PDU, максимум ${maxSmsPdu})`,
            });
            continue;
          }

          const rowCost = calculateSmsCostKopeks(analysis.pduCount, tariff.priceRuKopeks);
          validCount += 1;
          totalPdu += analysis.pduCount;
          totalCostKopeks += rowCost;

          previews.push({
            seqNum: previews.length + 1,
            rowNum: cleaned.rowNum,
            phone: cleaned.normalizedPhone,
            direction: 'ru',
            text: rendered.text,
            encoding: analysis.encoding,
            pdu: analysis.pduCount,
            costKopeks: rowCost,
          });
        }
      }
    }

    const totalSkipped = phoneAnalysis.hasBlockingIssues
      ? phoneAnalysis.issues.length + phoneAnalysis.duplicates.length
      : phoneAnalysis.duplicates.length + templateSkipped.length;

    kpiTotal.textContent = String(parsedFile.totalRows);
    kpiValid.textContent =
      !phoneAnalysis.hasBlockingIssues && hasTemplate ? String(validCount) : '0';
    kpiSkipped.textContent = String(totalSkipped);
    kpiPdu.textContent = String(totalPdu);
    kpiCost.textContent = formatKopeks(totalCostKopeks);

    // 4. Template-level skipped breakdown (duplicates & blocking phones have their own dedicated blocks)
    if (!phoneAnalysis.hasBlockingIssues && templateSkipped.length > 0) {
      skippedBox.hidden = false;
      const byReason = {
        missing_var: templateSkipped.filter((s) => s.reason === 'missing_var').length,
        empty_text: templateSkipped.filter((s) => s.reason === 'empty_text').length,
        pdu_limit_exceeded: templateSkipped.filter((s) => s.reason === 'pdu_limit_exceeded').length,
      };
      const parts: string[] = [];
      if (byReason.missing_var) parts.push(`пустая переменная: ${byReason.missing_var}`);
      if (byReason.empty_text) parts.push(`пустой текст: ${byReason.empty_text}`);
      if (byReason.pdu_limit_exceeded) parts.push(`превышен лимит PDU: ${byReason.pdu_limit_exceeded}`);

      skippedSummary.textContent = `Пропущено по шаблону: ${templateSkipped.length} (${parts.join(', ')})`;

      const sample = templateSkipped.slice(0, 20);
      skippedContent.innerHTML = `
        <ul style="margin:0;padding-left:18px;display:flex;flex-direction:column;gap:4px">
          ${sample
            .map(
              (s) =>
                `<li>Строка ${s.rowNum} (${escapeHtml(s.phoneRaw || 'пусто')}): ${escapeHtml(s.detail)}</li>`,
            )
            .join('')}
        </ul>
        ${
          templateSkipped.length > sample.length
            ? `<div class="fn-field-hint" style="margin-top:6px">И ещё ${templateSkipped.length - sample.length} строк…</div>`
            : ''
        }
      `;
    } else {
      skippedBox.hidden = true;
    }

    // 5. Full preview table with infinite scroll (preserve scroll & PSTN cells on template edits)
    const nextPreviews = !phoneAnalysis.hasBlockingIssues ? previews : [];
    const patchedInPlace =
      preservePreview && nextPreviews.length > 0 && patchRenderedPreviewCells(nextPreviews);

    if (!patchedInPlace) {
      const prevScrollTop = preservePreview ? previewTableWrap.scrollTop : 0;
      const prevRendered = preservePreview ? renderedPreviewCount : 0;

      resetPreviewCarrierLookup();
      allPreviews = nextPreviews;
      renderedPreviewCount = 0;
      previewTbody.innerHTML = '';

      if (allPreviews.length > 0) {
        previewSection.hidden = false;
        const targetCount = preservePreview
          ? Math.min(allPreviews.length, Math.max(PREVIEW_BATCH_SIZE, prevRendered))
          : Math.min(allPreviews.length, PREVIEW_BATCH_SIZE);
        const batch = allPreviews.slice(0, targetCount);
        const pendingPhones: string[] = [];
        previewTbody.insertAdjacentHTML('beforeend', renderPreviewBatchHtml(batch, pendingPhones));
        renderedPreviewCount = batch.length;
        updatePreviewFooterAndCounter();
        if (pendingPhones.length > 0) {
          enqueuePreviewCarrierLookup(pendingPhones, 150);
        }
        previewTableWrap.scrollTop = preservePreview ? prevScrollTop : 0;
      } else {
        previewTableWrap.scrollTop = 0;
        previewSection.hidden = true;
        previewCounter.textContent = '';
        previewFooter.hidden = true;
      }
    }

    // 6. Cache calculation state and update balance availability + launch button state
    lastTotalCostKopeks = totalCostKopeks;
    lastValidCount = validCount;
    lastPhoneHasBlockingIssues = phoneAnalysis.hasBlockingIssues;
    lastBlockingSummary = phoneAnalysis.blockingSummary;
    lastSenderBlockedMsg = senderBlockedMsg;
    lastHasTemplate = hasTemplate;

    updateBalanceAvailability();
  };

  const clearLoadedFileState = () => {
    clearTemplateDebounce();
    resetPreviewCarrierLookup();
    parsedFile = null;
    cachedPhoneAnalysis = null;
    cachedPhoneAnalysisKey = '';
    allPreviews = [];
    renderedPreviewCount = 0;
    previewTbody.innerHTML = '';
    previewTableWrap.scrollTop = 0;
    previewSection.hidden = true;
    previewCounter.textContent = '';
    previewFooter.hidden = true;
    editor.hidden = true;
    phoneSummaryEl.hidden = true;
    blockingBox.hidden = true;
    duplicatesBox.hidden = true;
    skippedBox.hidden = true;
    balanceError.hidden = true;
    lastTotalCostKopeks = 0;
    lastValidCount = 0;
    lastPhoneHasBlockingIssues = false;
    lastBlockingSummary = null;
    lastSenderBlockedMsg = null;
    lastHasTemplate = false;
    updateBalanceAvailability();
  };

  const handleFileUpload = async (file: File) => {
    if (isLaunching) {
      showToast('Дождитесь завершения запуска рассылки', 'warning');
      return;
    }
    if (!file.name.toLowerCase().endsWith('.xlsx')) {
      showToast('Поддерживаются только файлы формата .xlsx', 'danger');
      return;
    }

    const seq = ++uploadSeq;
    uploadAbort?.abort();
    const controller = new AbortController();
    uploadAbort = controller;

    // Immediately invalidate previous parsed file so a failed upload can never launch stale data
    isUploading = true;
    clearLoadedFileState();

    dropzoneTitle.textContent = `Загрузка и разбор ${file.name}…`;
    dropzoneSub.textContent = 'Пожалуйста, подождите';

    const fd = new FormData();
    fd.append('file', file);

    try {
      const res = await apiRequest<ParsedXlsxResponse>('/api/client/campaigns/parse-xlsx', {
        method: 'POST',
        body: fd,
        signal: controller.signal,
      });
      if (seq !== uploadSeq || controller.signal.aborted) return;

      isUploading = false;
      parsedFile = res;
      cachedPhoneAnalysis = null;
      cachedPhoneAnalysisKey = '';
      dropzoneTitle.textContent = `Загружен файл: ${res.filename}`;
      dropzoneSub.textContent = `Строк: ${res.totalRows} · Колонки: ${res.columns.join(', ')}`;

      phoneColSelect.innerHTML = res.columns
        .map(
          (col) =>
            `<option value="${escapeHtml(col)}" ${col === res.detectedPhoneColumn ? 'selected' : ''}>${escapeHtml(col)}</option>`,
        )
        .join('');

      editor.hidden = false;
      renderVariableChips();
      recalculateAllRows({ preservePreview: false });

      const initialCheck = cachedPhoneAnalysis ?? analyzeBulkPhoneColumn(res.rows, res.detectedPhoneColumn, res.rowNumbers);
      if (initialCheck.hasBlockingIssues) {
        showToast(
          `Файл загружен, но запуск заблокирован: найдено ${initialCheck.issues.length} невалидных или не-DEF номеров`,
          'danger',
        );
      } else if (initialCheck.duplicates.length > 0) {
        showToast(
          `Файл «${res.filename}» загружен: ${initialCheck.uniqueValidRows.length} уникальных DEF-номеров, очищено дубликатов: ${initialCheck.duplicates.length}`,
          'success',
        );
      } else {
        showToast(
          `Файл «${res.filename}» загружен (${initialCheck.uniqueValidRows.length} уникальных DEF-номеров)`,
          'success',
        );
      }
    } catch (err) {
      if (seq !== uploadSeq || controller.signal.aborted) return;
      isUploading = false;
      clearLoadedFileState();
      const msg = err instanceof ApiError ? err.message : 'Не удалось разобрать XLSX-файл';
      showToast(msg, 'danger');
      dropzoneTitle.textContent = 'Перетащите .xlsx файл сюда или нажмите для выбора';
      dropzoneSub.textContent = 'Ошибка разбора файла. Попробуйте другой .xlsx';
    } finally {
      if (uploadAbort === controller) {
        uploadAbort = null;
      }
      if (seq === uploadSeq) {
        isUploading = false;
        updateBalanceAvailability();
      }
    }
  };

  dropzone.addEventListener('click', () => {
    if (isLaunching) return;
    fileInput.click();
  });
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (isLaunching) return;
      fileInput.click();
    }
  });
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (isLaunching) return;
    dropzone.classList.add('is-dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('is-dragover'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('is-dragover');
    if (isLaunching) {
      showToast('Дождитесь завершения запуска рассылки', 'warning');
      return;
    }
    const file = e.dataTransfer?.files?.[0];
    if (file) void handleFileUpload(file);
  });
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (file) void handleFileUpload(file);
    fileInput.value = '';
  });

  phoneColSelect.addEventListener('change', () => {
    renderVariableChips();
    recalculateAllRows({ preservePreview: false });
  });
  senderSelect.addEventListener('change', () => recalculateAllRows({ preservePreview: true }));
  templateTextarea.addEventListener('input', () => {
    clearTemplateDebounce();
    templateDebounceTimer = window.setTimeout(() => {
      templateDebounceTimer = null;
      recalculateAllRows({ preservePreview: true });
    }, 150);
  });

  const resetUploadEditor = () => {
    uploadSeq += 1;
    uploadAbort?.abort();
    uploadAbort = null;
    isUploading = false;
    nameInput.value = '';
    templateTextarea.value = '';
    dropzoneTitle.textContent = 'Перетащите .xlsx файл сюда или нажмите для выбора';
    dropzoneSub.textContent =
      'Первая строка — заголовки колонок (например: phone, name, code). Разрешены только российские DEF-номера (+7 9XX), дубликаты очищаются автоматически';
    clearLoadedFileState();
  };

  resetBtn.addEventListener('click', resetUploadEditor);

  const campaignsTable = createCursorInfiniteTable<ClientCampaignDto>({
    tbody: campaignsTbody,
    tableWrap: campaignsTableWrap,
    colSpan: 12,
    pageSize: 20,
    maxLiveWindowRows: 100,
    visibilityEl: container,
    emptyText: 'Групповых рассылок пока нет',
    errorText: 'Не удалось загрузить рассылки',
    loadingText: 'Загрузка…',
    getId: (c) => String(c.id),
    getItemSignature: (c) => [
      c.id,
      c.name,
      c.status,
      c.queuedCount ?? 0,
      c.sentCount ?? 0,
      c.deliveredCount ?? 0,
      c.failedCount ?? 0,
      c.expiredCount ?? 0,
      c.completedAt,
      Boolean(c.hasSourceFile),
    ],
    fetchPage: ({ cursor, limit }) =>
      apiRequest<PaginatedResponse<ClientCampaignDto>>(
        `/api/client/campaigns${buildQuery({ limit, cursor: cursor ?? undefined })}`,
      ),
    renderRow: (c) => {
      const total = c.validRows;
      const queued = c.queuedCount ?? 0;
      const sent = c.sentCount ?? 0;
      const delivered = c.deliveredCount ?? 0;
      const failed = c.failedCount ?? 0;
      const expired = c.expiredCount ?? 0;
      const completedCount = delivered + failed + expired;
      const pendingCount = queued + sent;
      const isFinished =
        pendingCount === 0 &&
        (total === 0 || completedCount >= total) &&
        c.status !== 'processing';

      const sourceHtml = c.hasSourceFile
        ? `<a href="/api/client/campaigns/${c.id}/source.xlsx" class="fn-report-link" download>Скачать</a>`
        : `<span class="fn-field-hint" title="Исходный файл не сохранялся для ранее созданных рассылок">—</span>`;

      const reportHtml = isFinished
        ? `<a href="/api/client/campaigns/${c.id}/report.xlsx" class="fn-report-link" download>Скачать</a>`
        : `<span class="fn-report-progress tabular">В процессе отправки, <strong>${completedCount}</strong> из <strong>${total}</strong></span>`;

      return `
        <tr>
          <td class="tabular">${renderDateTimeCell(c.createdAt)}</td>
          <td style="font-weight:500">${escapeHtml(c.name)}</td>
          <td class="tabular" style="white-space:nowrap">${escapeHtml(formatPhoneDisplay(c.senderNumber))}</td>
          <td>${renderStatusBadge(c.status)}</td>
          <td class="tabular">
            <div>${c.totalPduEstimated} PDU</div>
            <div style="font-weight:600">${escapeHtml(formatKopeks(c.estimatedCostKopeks))}</div>
          </td>
          <td class="tabular" style="font-weight:600">${total}</td>
          <td class="tabular">${sent}</td>
          <td class="tabular"${delivered > 0 ? ' style="color:var(--fn-success);font-weight:600"' : ''}>${delivered}</td>
          <td class="tabular"${failed > 0 ? ' style="color:var(--fn-danger);font-weight:600"' : ''}>${failed}</td>
          <td class="tabular">${expired}</td>
          <td>${sourceHtml}</td>
          <td class="fn-col-stretch">${reportHtml}</td>
        </tr>
      `;
    },
    onDataChanged: (_items, isBackground) => {
      if (isBackground) {
        void ctx.refreshBalance();
      }
    },
  });

  const campaignsPoller = createAutoRefresh({
    task: async (isBackground) => {
      await campaignsTable.refresh(isBackground);
    },
    fastIntervalMs: 4_000,
    idleIntervalMs: 15_000,
    watchVisibilityEl: container,
    isHot: () =>
      campaignsTable
        .getLiveItems()
        .some((c) => c.status === 'processing' || (c.queuedCount ?? 0) + (c.sentCount ?? 0) > 0),
  });

  launchBtn.addEventListener('click', async () => {
    if (templateDebounceTimer !== null) {
      recalculateAllRows({ preservePreview: true });
    }
    if (!parsedFile || isUploading || isLaunching || launchBtn.disabled) return;
    const precheck = ensurePhoneAnalysis(parsedFile, phoneColSelect.value);
    if (precheck.hasBlockingIssues) {
      recalculateAllRows({ preservePreview: false });
      showToast(
        precheck.blockingSummary ?? 'В файле есть номера, не соответствующие формату российских DEF-номеров',
        'danger',
      );
      return;
    }

    isLaunching = true;
    launchBtn.disabled = true;
    launchBtn.textContent = 'Запуск рассылки…';

    try {
      const res = await apiRequest<{
        campaign: ClientCampaignDto;
        balance?: ClientBalanceResponse;
      }>('/api/client/campaigns/launch', {
        method: 'POST',
        body: {
          uploadId: parsedFile.uploadId,
          name: nameInput.value.trim() || undefined,
          senderNumber: senderSelect.value,
          phoneColumn: phoneColSelect.value,
          templateText: templateTextarea.value,
        },
      });

      const camp = res.campaign ?? (res as unknown as ClientCampaignDto);
      resetUploadEditor();
      showToast(`Рассылка «${camp.name}» запущена (${camp.validRows} получателей)`, 'success');

      if (res.balance) {
        ctx.updateBalanceUI(res.balance);
      } else {
        void ctx.refreshBalance();
      }
      void campaignsTable
        .reset({ showLoading: false })
        .catch(() => {})
        .then(() => campaignsPoller.reschedule());
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Не удалось запустить рассылку';
      showToast(msg, 'danger');
      void ctx.refreshBalance();
    } finally {
      isLaunching = false;
      launchBtn.textContent = 'Запустить рассылку';
      recalculateAllRows();
    }
  });

  campaignsRefresh.addEventListener('click', () => {
    void campaignsTable
      .reset({ showLoading: false })
      .catch(() => {})
      .then(() => campaignsPoller.reschedule());
    void ctx.refreshBalance();
  });

  const onBalanceEvent = () => updateBalanceAvailability();
  window.addEventListener('fn:balance-updated', onBalanceEvent);

  let campaignsInitialized = false;
  let initialVisibilityObserver: MutationObserver | null = null;
  let destroyed = false;

  const ensureCampaignsInitialized = () => {
    if (destroyed || campaignsInitialized || container.hidden) return;
    campaignsInitialized = true;
    initialVisibilityObserver?.disconnect();
    initialVisibilityObserver = null;
    void campaignsTable
      .reset({ showLoading: true })
      .catch(() => {})
      .then(() => {
        if (!destroyed) {
          campaignsPoller.start(false);
        }
      });
  };

  if (!container.hidden) {
    ensureCampaignsInitialized();
  } else {
    initialVisibilityObserver = new MutationObserver(() => {
      if (!container.hidden) {
        ensureCampaignsInitialized();
      }
    });
    initialVisibilityObserver.observe(container, {
      attributes: true,
      attributeFilter: ['hidden'],
    });
  }

  return () => {
    destroyed = true;
    initialVisibilityObserver?.disconnect();
    initialVisibilityObserver = null;
    uploadSeq += 1;
    uploadAbort?.abort();
    uploadAbort = null;
    clearTemplateDebounce();
    campaignsPoller.stop();
    campaignsTable.destroy();
    previewObserver.disconnect();
    previewTableWrap.removeEventListener('scroll', onPreviewScroll);
    resetPreviewCarrierLookup();
    window.removeEventListener('fn:balance-updated', onBalanceEvent);
  };
}
