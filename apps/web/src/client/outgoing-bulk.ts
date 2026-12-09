import {
  analyzeSmsText,
  calculateSmsCostKopeks,
  formatKopeks,
  formatPhoneDisplay,
  normalizePhone,
  renderTemplate,
  type ClientCampaignDto,
  type PaginatedResponse,
  type ParsedXlsxResponse,
  type PhoneCarrierInfoDto,
  type PhoneDirection,
} from '@finenumbers/shared';
import { apiRequest, ApiError, buildQuery } from '../lib/api';
import { createAutoRefresh, type AutoRefreshController } from '../lib/auto-refresh';
import {
  escapeHtml,
  formatDateTime,
  insertAtCursor,
  renderCarrierCell,
  renderStatusBadge,
  showToast,
} from '../lib/dom';
import type { ClientAppContext } from './main';

interface SkippedRowInfo {
  rowNum: number;
  phoneRaw: string;
  reason:
    | 'invalid_phone'
    | 'duplicate'
    | 'missing_var'
    | 'direction_disallowed'
    | 'empty_text'
    | 'pdu_limit_exceeded';
  detail: string;
}

interface PreviewRowInfo {
  rowNum: number;
  phone: string;
  direction: PhoneDirection;
  text: string;
  encoding: string;
  pdu: number;
  costKopeks: number;
}

export function mountOutgoingBulk(container: HTMLElement, ctx: ClientAppContext): () => void {
  const { me } = ctx;
  const numbers = me.numbers;
  const hasSingleNumber = numbers.length === 1;
  const hasNoNumbers = numbers.length === 0;

  let parsedFile: ParsedXlsxResponse | null = null;
  let activeCampaignId: number | null = null;
  let activeCampaignPoller: AutoRefreshController | null = null;
  let latestCampaigns: ClientCampaignDto[] = [];
  let lastCampaignsSig = '';
  let campaignsReqSeq = 0;
  let isLaunching = false;

  const previewCarrierCache = new Map<string, PhoneCarrierInfoDto>();
  let previewLookupTimer: number | null = null;
  let previewLookupAbort: AbortController | null = null;
  let previewLookupSeq = 0;

  const cancelPreviewCarrierLookup = () => {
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

  const schedulePreviewCarrierLookup = (phones: string[]) => {
    const missing = Array.from(new Set(phones.filter((p) => !previewCarrierCache.has(p))));
    if (missing.length === 0) {
      return;
    }

    cancelPreviewCarrierLookup();
    const seq = ++previewLookupSeq;
    previewLookupTimer = window.setTimeout(async () => {
      previewLookupTimer = null;
      const controller = new AbortController();
      previewLookupAbort = controller;
      try {
        const res = await apiRequest<{ items: Record<string, PhoneCarrierInfoDto> }>(
          '/api/client/phone-info/batch',
          {
            method: 'POST',
            body: { phones: missing },
            signal: controller.signal,
          },
        );
        if (seq !== previewLookupSeq) return;
        for (const phone of missing) {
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
        if (controller.signal.aborted || seq !== previewLookupSeq) return;
        console.error(err);
        for (const phone of missing) {
          applyPreviewCarrierCell(phone, null);
        }
      } finally {
        if (previewLookupAbort === controller) {
          previewLookupAbort = null;
        }
      }
    }, 200);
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
          <div class="fn-dropzone-sub" id="bulk-dropzone-sub">Первая строка файла используется как заголовки колонок (например: phone, name, code)</div>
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
              <h3 class="fn-card-title">Предпросмотр первых 5 сообщений</h3>
            </div>
            <div class="fn-table-wrap">
              <table class="fn-table">
                <thead>
                  <tr>
                    <th>Строка</th>
                    <th>Получатель</th>
                    <th>Оператор связи</th>
                    <th>Итоговый текст SMS</th>
                    <th>Кодировка / PDU</th>
                    <th>Стоимость</th>
                  </tr>
                </thead>
                <tbody id="bulk-preview-tbody"></tbody>
              </table>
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

      <article class="card fn-form-stack" id="bulk-progress-card" hidden>
        <div class="fn-card-header" style="margin-bottom:0">
          <div>
            <h2 class="fn-card-title" id="bulk-progress-title">Прогресс рассылки</h2>
            <p class="fn-card-desc" id="bulk-progress-sub"></p>
          </div>
          <span id="bulk-progress-status"></span>
        </div>
        <div class="fn-progress-wrap">
          <div class="fn-progress-fill" id="bulk-progress-fill" style="width:0%"></div>
        </div>
        <div class="fn-calc-strip" id="bulk-progress-stats"></div>
      </article>

      <article class="card">
        <div class="fn-card-header">
          <div>
            <h2 class="fn-card-title">Недавние групповые рассылки</h2>
          </div>
          <button type="button" class="outline fn-btn-sm" id="bulk-campaigns-refresh">Обновить</button>
        </div>
        <div class="fn-table-wrap">
          <table class="fn-table">
            <thead>
              <tr>
                <th>Дата</th>
                <th>Название</th>
                <th>Отправитель</th>
                <th>Статус</th>
                <th>Получатели</th>
                <th>PDU / Оценка</th>
              </tr>
            </thead>
            <tbody id="bulk-campaigns-tbody">
              <tr><td colspan="6" class="fn-loading-state">Загрузка…</td></tr>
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

  const skippedBox = container.querySelector<HTMLElement>('#bulk-skipped-box')!;
  const skippedSummary = container.querySelector<HTMLElement>('#bulk-skipped-summary')!;
  const skippedContent = container.querySelector<HTMLElement>('#bulk-skipped-content')!;

  const previewSection = container.querySelector<HTMLElement>('#bulk-preview-section')!;
  const previewTbody = container.querySelector<HTMLElement>('#bulk-preview-tbody')!;
  const balanceError = container.querySelector<HTMLElement>('#bulk-balance-error')!;
  const launchBtn = container.querySelector<HTMLButtonElement>('#bulk-launch-btn')!;
  const resetBtn = container.querySelector<HTMLButtonElement>('#bulk-reset-btn')!;

  const progressCard = container.querySelector<HTMLElement>('#bulk-progress-card')!;
  const progressTitle = container.querySelector<HTMLElement>('#bulk-progress-title')!;
  const progressSub = container.querySelector<HTMLElement>('#bulk-progress-sub')!;
  const progressStatus = container.querySelector<HTMLElement>('#bulk-progress-status')!;
  const progressFill = container.querySelector<HTMLElement>('#bulk-progress-fill')!;
  const progressStats = container.querySelector<HTMLElement>('#bulk-progress-stats')!;

  const campaignsTbody = container.querySelector<HTMLElement>('#bulk-campaigns-tbody')!;
  const campaignsRefresh = container.querySelector<HTMLButtonElement>('#bulk-campaigns-refresh')!;

  if (hasSingleNumber) {
    senderSelect.value = numbers[0].phoneNumber;
  }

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

  const recalculateAllRows = () => {
    const available = ctx.me.client.availableKopeks;
    kpiAvail.textContent = formatKopeks(available);

    if (!parsedFile) {
      launchBtn.disabled = true;
      return;
    }

    const phoneCol = phoneColSelect.value;
    const templateText = templateTextarea.value;
    const seenPhones = new Set<string>();

    let validCount = 0;
    let totalPdu = 0;
    let totalCostKopeks = 0;
    const skipped: SkippedRowInfo[] = [];
    const previews: PreviewRowInfo[] = [];

    const tariff = me.client.tariff;
    const selectedSender = numbers.find((n) => n.phoneNumber === senderSelect.value) ?? null;
    const maxSmsPdu = parsedFile.maxSmsPdu ?? 10;
    const hasTemplate = templateText.trim().length > 0;

    parsedFile.rows.forEach((row, idx) => {
      const rowNum = idx + 2; // 1-based header + data row
      const phoneRaw = String(row[phoneCol] ?? '').trim();
      const norm = normalizePhone(phoneRaw);

      if (!norm.valid || !norm.normalized || !norm.direction) {
        skipped.push({
          rowNum,
          phoneRaw,
          reason: 'invalid_phone',
          detail: norm.error || 'Некорректный номер телефона',
        });
        return;
      }

      if (seenPhones.has(norm.normalized)) {
        skipped.push({
          rowNum,
          phoneRaw: formatPhoneDisplay(norm.normalized),
          reason: 'duplicate',
          detail: `Дубликат номера ${formatPhoneDisplay(norm.normalized)}`,
        });
        return;
      }

      if (selectedSender) {
        if (norm.direction === 'ru' && !selectedSender.smsDomOut) {
          skipped.push({
            rowNum,
            phoneRaw: formatPhoneDisplay(norm.normalized),
            reason: 'direction_disallowed',
            detail: 'На выбранном номере не подключена отправка SMS по РФ',
          });
          return;
        }
        if (norm.direction === 'intl' && !selectedSender.smsIntOut) {
          skipped.push({
            rowNum,
            phoneRaw: formatPhoneDisplay(norm.normalized),
            reason: 'direction_disallowed',
            detail: 'На выбранном номере не подключена международная отправка SMS',
          });
          return;
        }
      }

      if (norm.direction === 'intl' && (!tariff.allowIntl || tariff.priceIntlKopeks == null)) {
        skipped.push({
          rowNum,
          phoneRaw: formatPhoneDisplay(norm.normalized),
          reason: 'direction_disallowed',
          detail: 'Международное направление недоступно по тарифу',
        });
        return;
      }

      if (!hasTemplate) {
        seenPhones.add(norm.normalized);
        return;
      }

      const rendered = renderTemplate(templateText, row);
      if (rendered.missingVars.length > 0) {
        skipped.push({
          rowNum,
          phoneRaw: formatPhoneDisplay(norm.normalized),
          reason: 'missing_var',
          detail: `Пустые переменные: ${rendered.missingVars.map((v) => `{{${v}}}`).join(', ')}`,
        });
        return;
      }

      const analysis = analyzeSmsText(rendered.text);
      if (analysis.pduCount < 1) {
        skipped.push({
          rowNum,
          phoneRaw: formatPhoneDisplay(norm.normalized),
          reason: 'empty_text',
          detail: 'Пустой итоговый текст SMS',
        });
        return;
      }

      if (analysis.pduCount > maxSmsPdu) {
        skipped.push({
          rowNum,
          phoneRaw: formatPhoneDisplay(norm.normalized),
          reason: 'pdu_limit_exceeded',
          detail: `Превышен лимит сегментов (${analysis.pduCount} PDU, максимум ${maxSmsPdu})`,
        });
        return;
      }

      seenPhones.add(norm.normalized);

      const pricePerPdu =
        norm.direction === 'intl' && tariff.priceIntlKopeks != null
          ? tariff.priceIntlKopeks
          : tariff.priceRuKopeks;
      const rowCost = calculateSmsCostKopeks(analysis.pduCount, pricePerPdu);

      validCount += 1;
      totalPdu += analysis.pduCount;
      totalCostKopeks += rowCost;

      if (previews.length < 5) {
        previews.push({
          rowNum,
          phone: norm.normalized,
          direction: norm.direction,
          text: rendered.text,
          encoding: analysis.encoding,
          pdu: analysis.pduCount,
          costKopeks: rowCost,
        });
      }
    });

    kpiTotal.textContent = String(parsedFile.totalRows);
    kpiValid.textContent = hasTemplate ? String(validCount) : '0';
    kpiSkipped.textContent = String(skipped.length);
    kpiPdu.textContent = String(totalPdu);
    kpiCost.textContent = formatKopeks(totalCostKopeks);

    // Skipped breakdown
    if (skipped.length > 0) {
      skippedBox.hidden = false;
      const byReason = {
        invalid_phone: skipped.filter((s) => s.reason === 'invalid_phone').length,
        duplicate: skipped.filter((s) => s.reason === 'duplicate').length,
        missing_var: skipped.filter((s) => s.reason === 'missing_var').length,
        direction_disallowed: skipped.filter((s) => s.reason === 'direction_disallowed').length,
        empty_text: skipped.filter((s) => s.reason === 'empty_text').length,
        pdu_limit_exceeded: skipped.filter((s) => s.reason === 'pdu_limit_exceeded').length,
      };
      const parts: string[] = [];
      if (byReason.invalid_phone) parts.push(`невалидный номер: ${byReason.invalid_phone}`);
      if (byReason.duplicate) parts.push(`дубликаты: ${byReason.duplicate}`);
      if (byReason.missing_var) parts.push(`пустая переменная: ${byReason.missing_var}`);
      if (byReason.direction_disallowed) parts.push(`направление недоступно: ${byReason.direction_disallowed}`);
      if (byReason.empty_text) parts.push(`пустой текст: ${byReason.empty_text}`);
      if (byReason.pdu_limit_exceeded) parts.push(`превышен лимит PDU: ${byReason.pdu_limit_exceeded}`);

      skippedSummary.textContent = `Пропущено строк: ${skipped.length} (${parts.join(', ')})`;

      const sample = skipped.slice(0, 20);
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
          skipped.length > sample.length
            ? `<div class="fn-field-hint" style="margin-top:6px">И ещё ${skipped.length - sample.length} строк…</div>`
            : ''
        }
      `;
    } else {
      skippedBox.hidden = true;
    }

    // 5-row preview table
    if (previews.length > 0) {
      previewSection.hidden = false;
      const pendingPhones: string[] = [];
      previewTbody.innerHTML = previews
        .map((row) => {
          let carrierHtml: string;
          if (row.direction === 'intl') {
            carrierHtml = renderCarrierCell(null, null, { direction: 'intl' });
          } else {
            const cached = previewCarrierCache.get(row.phone);
            if (cached) {
              carrierHtml = renderCarrierCell(cached.operator, cached.garTerritory, {
                direction: 'ru',
              });
            } else {
              pendingPhones.push(row.phone);
              carrierHtml = renderCarrierCell(null, null, { loading: true });
            }
          }
          return `
            <tr>
              <td class="tabular">${row.rowNum}</td>
              <td class="tabular" style="white-space:nowrap">${escapeHtml(formatPhoneDisplay(row.phone))}</td>
              <td class="fn-col-carrier" data-preview-carrier-phone="${escapeHtml(row.phone)}">${carrierHtml}</td>
              <td style="white-space:pre-wrap;word-break:break-word">${escapeHtml(row.text)}</td>
              <td class="tabular">${escapeHtml(row.encoding)} · ${row.pdu} PDU</td>
              <td class="tabular" style="font-weight:600">${escapeHtml(formatKopeks(row.costKopeks))}</td>
            </tr>
          `;
        })
        .join('');
      if (pendingPhones.length > 0) {
        schedulePreviewCarrierLookup(pendingPhones);
      } else {
        cancelPreviewCarrierLookup();
      }
    } else {
      previewSection.hidden = true;
      cancelPreviewCarrierLookup();
    }

    // Balance check
    const insufficient = totalCostKopeks > available;
    kpiCostCard.classList.toggle('is-danger', insufficient);
    kpiCostCard.classList.toggle('is-accent', !insufficient);

    if (insufficient) {
      balanceError.hidden = false;
      balanceError.textContent = `Недостаточно доступных средств для рассылки: требуется ${formatKopeks(totalCostKopeks)}, доступно ${formatKopeks(available)}.`;
    } else {
      balanceError.hidden = true;
      balanceError.textContent = '';
    }

    launchBtn.disabled =
      isLaunching ||
      hasNoNumbers ||
      !senderSelect.value ||
      !hasTemplate ||
      validCount === 0 ||
      insufficient;
  };

  const handleFileUpload = async (file: File) => {
    if (!file.name.toLowerCase().endsWith('.xlsx')) {
      showToast('Поддерживаются только файлы формата .xlsx', 'danger');
      return;
    }

    dropzoneTitle.textContent = `Загрузка и разбор ${file.name}…`;
    dropzoneSub.textContent = 'Пожалуйста, подождите';

    const fd = new FormData();
    fd.append('file', file);

    try {
      const res = await apiRequest<ParsedXlsxResponse>('/api/client/campaigns/parse-xlsx', {
        method: 'POST',
        body: fd,
      });

      parsedFile = res;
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
      recalculateAllRows();
      showToast(`Файл «${res.filename}» загружен (${res.totalRows} строк)`, 'success');
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Не удалось разобрать XLSX-файл';
      showToast(msg, 'danger');
      dropzoneTitle.textContent = 'Перетащите .xlsx файл сюда или нажмите для выбора';
      dropzoneSub.textContent = 'Ошибка разбора файла. Попробуйте другой .xlsx';
    }
  };

  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
  });
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('is-dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('is-dragover'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('is-dragover');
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
    recalculateAllRows();
  });
  senderSelect.addEventListener('change', recalculateAllRows);
  templateTextarea.addEventListener('input', recalculateAllRows);

  const resetUploadEditor = () => {
    parsedFile = null;
    editor.hidden = true;
    nameInput.value = '';
    templateTextarea.value = '';
    dropzoneTitle.textContent = 'Перетащите .xlsx файл сюда или нажмите для выбора';
    dropzoneSub.textContent =
      'Первая строка файла используется как заголовки колонок (например: phone, name, code)';
    recalculateAllRows();
  };

  resetBtn.addEventListener('click', resetUploadEditor);

  const renderProgress = (camp: ClientCampaignDto) => {
    progressCard.hidden = false;
    progressTitle.textContent = `Рассылка #${camp.id}: ${camp.name}`;
    progressSub.textContent = `Файл: ${camp.sourceFilename} · Отправитель: ${formatPhoneDisplay(camp.senderNumber)}`;
    progressStatus.innerHTML = renderStatusBadge(camp.status);

    const delivered = camp.deliveredCount ?? 0;
    const failed = camp.failedCount ?? 0;
    const expired = camp.expiredCount ?? 0;
    const sent = camp.sentCount ?? 0;
    const queued = camp.queuedCount ?? 0;
    const total = Math.max(camp.validRows, 1);
    const terminal = delivered + failed + expired;
    const pct = Math.min(100, Math.round(((terminal + sent * 0.5) / total) * 100));

    progressFill.style.width = `${camp.status === 'completed' ? 100 : pct}%`;
    progressStats.innerHTML = `
      <span class="fn-calc-item">Всего: <strong>${camp.validRows}</strong></span>
      <span class="fn-calc-item">В очереди: <strong>${queued}</strong></span>
      <span class="fn-calc-item">Отправлено: <strong>${sent}</strong></span>
      <span class="fn-calc-item" style="color:var(--fn-success)">Доставлено: <strong>${delivered}</strong></span>
      <span class="fn-calc-item" style="color:var(--fn-danger)">Ошибка: <strong>${failed}</strong></span>
      ${expired > 0 ? `<span class="fn-calc-item">Истёк срок: <strong>${expired}</strong></span>` : ''}
      <span class="fn-calc-cost">Оценка: ${escapeHtml(formatKopeks(camp.estimatedCostKopeks))}</span>
    `;
  };

  const pollActiveCampaign = async () => {
    if (!activeCampaignId) return;
    const camp = await apiRequest<ClientCampaignDto>(`/api/client/campaigns/${activeCampaignId}`);
    renderProgress(camp);
    void ctx.refreshBalance();
    if (camp.status !== 'processing') {
      activeCampaignPoller?.stop();
      activeCampaignPoller = null;
      activeCampaignId = null;
      void loadCampaigns(true);
    }
  };

  const loadCampaigns = async (isBackground = false) => {
    const seq = ++campaignsReqSeq;
    try {
      const res = await apiRequest<PaginatedResponse<ClientCampaignDto>>(
        `/api/client/campaigns${buildQuery({ page: 1, limit: 10 })}`,
      );
      if (seq !== campaignsReqSeq) return;

      latestCampaigns = res.items;
      const nextSig = JSON.stringify(
        res.items.map((c) => [
          c.id,
          c.status,
          c.queuedCount ?? 0,
          c.sentCount ?? 0,
          c.deliveredCount ?? 0,
          c.failedCount ?? 0,
          c.expiredCount ?? 0,
          c.completedAt,
        ]),
      );

      if (nextSig === lastCampaignsSig && lastCampaignsSig !== '') {
        return;
      }
      const hadPrevious = lastCampaignsSig !== '';
      lastCampaignsSig = nextSig;

      if (res.items.length === 0) {
        campaignsTbody.innerHTML = `<tr><td colspan="6" class="fn-empty-state">Групповых рассылок пока нет</td></tr>`;
        return;
      }

      campaignsTbody.innerHTML = res.items
        .map((c) => {
          const delivered = c.deliveredCount ?? 0;
          const sent = c.sentCount ?? 0;
          const queued = c.queuedCount ?? 0;
          const failed = (c.failedCount ?? 0) + (c.expiredCount ?? 0);
          const progressParts: string[] = [];
          if (delivered > 0) progressParts.push(`дост. ${delivered}`);
          if (sent > 0) progressParts.push(`отпр. ${sent}`);
          if (queued > 0) progressParts.push(`очер. ${queued}`);
          if (failed > 0) progressParts.push(`ош. ${failed}`);
          const progressHint =
            progressParts.length > 0
              ? `<div class="fn-field-hint">${escapeHtml(progressParts.join(' · '))}</div>`
              : '';

          return `
            <tr>
              <td class="tabular" style="white-space:nowrap">${escapeHtml(formatDateTime(c.createdAt))}</td>
              <td>
                <div style="font-weight:500">${escapeHtml(c.name)}</div>
                <div class="fn-field-hint">${escapeHtml(c.sourceFilename)}</div>
              </td>
              <td class="tabular" style="white-space:nowrap">${escapeHtml(formatPhoneDisplay(c.senderNumber))}</td>
              <td>${renderStatusBadge(c.status)}</td>
              <td class="tabular">
                <div>
                  ${c.validRows} из ${c.totalRows}
                  ${c.skippedRows > 0 ? `<span class="fn-field-hint">(проп. ${c.skippedRows})</span>` : ''}
                </div>
                ${progressHint}
              </td>
              <td class="tabular">
                <div>${c.totalPduEstimated} PDU</div>
                <div style="font-weight:600">${escapeHtml(formatKopeks(c.estimatedCostKopeks))}</div>
              </td>
            </tr>
          `;
        })
        .join('');

      if (isBackground && hadPrevious) {
        void ctx.refreshBalance();
      }
    } catch (err) {
      if (!isBackground && lastCampaignsSig === '') {
        campaignsTbody.innerHTML = `<tr><td colspan="6" class="fn-empty-state">Не удалось загрузить рассылки</td></tr>`;
      }
      console.error(err);
      if (isBackground) throw err;
    }
  };

  const campaignsPoller = createAutoRefresh({
    task: (isBackground) => loadCampaigns(isBackground),
    fastIntervalMs: 4_000,
    idleIntervalMs: 15_000,
    watchVisibilityEl: container,
    isHot: () =>
      activeCampaignId !== null || latestCampaigns.some((c) => c.status === 'processing'),
  });

  launchBtn.addEventListener('click', async () => {
    if (!parsedFile || launchBtn.disabled) return;

    isLaunching = true;
    launchBtn.disabled = true;
    launchBtn.textContent = 'Запуск рассылки…';

    try {
      const res = await apiRequest<{ campaign: ClientCampaignDto }>('/api/client/campaigns/launch', {
        method: 'POST',
        body: {
          uploadId: parsedFile.uploadId,
          name: nameInput.value.trim() || parsedFile.filename,
          senderNumber: senderSelect.value,
          phoneColumn: phoneColSelect.value,
          templateText: templateTextarea.value,
        },
      });

      const camp = (res as { campaign?: ClientCampaignDto }).campaign ?? (res as unknown as ClientCampaignDto);
      activeCampaignId = camp.id;
      resetUploadEditor();
      renderProgress(camp);
      showToast(`Рассылка «${camp.name}» запущена (${camp.validRows} получателей)`, 'success');

      void ctx.refreshBalance();
      void loadCampaigns(false).then(() => campaignsPoller.reschedule());

      activeCampaignPoller?.stop();
      activeCampaignPoller = createAutoRefresh({
        task: () => pollActiveCampaign(),
        fastIntervalMs: 3_000,
        idleIntervalMs: 3_000,
        watchVisibilityEl: container,
        isHot: () => true,
      });
      activeCampaignPoller.start(false);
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
    void loadCampaigns(false).then(() => campaignsPoller.reschedule());
    void ctx.refreshBalance();
  });

  const onBalanceEvent = () => recalculateAllRows();
  window.addEventListener('fn:balance-updated', onBalanceEvent);

  void loadCampaigns(false).then(() => campaignsPoller.start(false));

  return () => {
    activeCampaignPoller?.stop();
    campaignsPoller.stop();
    cancelPreviewCarrierLookup();
    window.removeEventListener('fn:balance-updated', onBalanceEvent);
  };
}
