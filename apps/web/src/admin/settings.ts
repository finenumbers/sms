import type {
  PaginatedResponse,
  ProviderWebhookLogDto,
  QueueHealthDto,
  RemoteWebhooksStatusDto,
  SystemSettingsDto,
  TestConnectionResponse,
} from '@finenumbers/shared';
import { apiRequest, ApiError, buildQuery } from '../lib/api';
import { createAutoRefresh } from '../lib/auto-refresh';
import {
  bindGuardedClick,
  bindGuardedSubmit,
  closeDialog,
  escapeHtml,
  formatDateTime,
  getDialogToken,
  openDialog,
  renderStatusBadge,
  showToast,
} from '../lib/dom';
import { createCursorInfiniteTable } from '../lib/infinite-list';
import type { AdminAppContext } from './main';

const QUEUE_DESCRIPTIONS: Record<string, string> = {
  'sms.send': 'отправка исходящих SMS',
  'sms.reconcile-sent': 'повторная фиксация отправленных SMS',
  'sms.poll': 'опрос статусов и входящих SMS',
  'billing.ttl-expire': 'возврат просроченных холдов и очистка',
  'numbers.sync': 'синхронизация номеров Runexis',
};

export function mountAdminSettings(container: HTMLElement, _ctx: AdminAppContext): () => void {
  let settings: SystemSettingsDto | null = null;
  let hasActiveQueueJobs = false;
  let lastQueueSig = '';
  let destroyed = false;
  let settingsReqSeq = 0;
  let remoteWebhooksReqSeq = 0;
  let queueReqSeq = 0;

  container.innerHTML = `
    <div class="fn-page-header">
      <div>
        <h1 class="fn-page-title">Настройки системы и шлюза Runexis</h1>
        <p class="fn-page-subtitle">Доступ к API Runexis, параметры биллинга, синхронизация, вебхуки и диагностика</p>
      </div>
      <button type="button" class="outline fn-btn-sm" id="settings-reload-btn">Обновить всё</button>
    </div>

    <div class="fn-form-stack">
      <!-- Card 1: Runexis API Access -->
      <article class="card fn-form-stack">
        <div class="fn-card-header" style="margin-bottom:0">
          <div>
            <h2 class="fn-card-title">1. Доступ к API Runexis</h2>
            <p class="fn-card-desc">Учётные данные хранятся в БД (пароль зашифрован AES-256-GCM и никогда не возвращается в открытом виде)</p>
          </div>
          <span id="set-pass-status"></span>
        </div>

        <form id="form-runexis-access" class="fn-form-stack">
          <div class="fn-form-grid-3">
            <label class="fn-field">
              <span>Base URL</span>
              <input type="url" id="set-base-url" name="runexisBaseUrl" placeholder="https://didapi.runexis.ru" />
            </label>
            <label class="fn-field">
              <span>Email аккаунта Runexis</span>
              <input type="email" id="set-email" name="runexisEmail" placeholder="api@company.ru" />
            </label>
            <label class="fn-field">
              <span>Новый пароль (оставьте пустым, чтобы не менять)</span>
              <input type="password" id="set-password" name="runexisPassword" autocomplete="new-password" placeholder="••••••••" />
            </label>
          </div>

          <div id="test-conn-result" class="fn-alert" hidden></div>

          <div class="fn-actions-row">
            <button type="submit" class="fn-btn-yellow" id="save-access-btn">Сохранить доступ</button>
            <button type="button" class="outline" id="test-conn-btn">Проверить подключение</button>
          </div>
        </form>
      </article>

      <!-- Card 2: Billing & Limits -->
      <article class="card fn-form-stack">
        <div class="fn-card-header" style="margin-bottom:0">
          <div>
            <h2 class="fn-card-title">2. Биллинг и лимиты отправки</h2>
            <p class="fn-card-desc">Изменения применяются немедленно ко всем новым отправкам и фоновым задачам</p>
          </div>
        </div>

        <form id="form-billing-limits" class="fn-form-stack">
          <div class="fn-form-grid-4">
            <label class="fn-field">
              <span>TTL возврата холда (часов, 1–168)</span>
              <input type="number" id="set-ttl" name="dlrTtlHours" min="1" max="168" required />
              <span class="fn-field-hint">Через сколько часов холд вернётся, если нет delivered</span>
            </label>
            <label class="fn-field">
              <span>Скорость отправки (SMS/сек, 1–100)</span>
              <input type="number" id="set-rate" name="sendRatePerSec" min="1" max="100" required />
              <span class="fn-field-hint">Лимит нагрузки на шлюз при рассылках</span>
            </label>
            <label class="fn-field">
              <span>Макс. строк в XLSX (10–100000)</span>
              <input type="number" id="set-max-rows" name="maxXlsxRows" min="10" max="100000" required />
            </label>
            <label class="fn-field">
              <span>Макс. PDU в одном SMS (1–20)</span>
              <input type="number" id="set-max-pdu" name="maxSmsPdu" min="1" max="20" required />
            </label>
          </div>

          <div class="fn-actions-row">
            <button type="submit" class="fn-btn-yellow" id="save-limits-btn">Сохранить лимиты</button>
          </div>
        </form>
      </article>

      <!-- Card 3: Sync & Webhooks -->
      <article class="card fn-form-stack">
        <div class="fn-card-header" style="margin-bottom:0">
          <div>
            <h2 class="fn-card-title">3. Синхронизация и вебхуки</h2>
            <p class="fn-card-desc">Гибридное получение статусов доставки и входящих SMS (вебхуки + фоновый поллинг)</p>
          </div>
        </div>

        <form id="form-sync-webhooks" class="fn-form-stack">
          <div class="fn-form-grid-3">
            <label class="fn-field">
              <span>Интервал поллинга статистики (сек, 5–300)</span>
              <input type="number" id="set-poll-sec" name="pollIntervalSec" min="5" max="300" required />
            </label>
            <label class="fn-field">
              <span>Автосинхронизация номеров (мин, 5–1440)</span>
              <input type="number" id="set-num-min" name="numbersSyncIntervalMin" min="5" max="1440" required />
            </label>
            <label class="fn-field">
              <span>Публичный URL сервиса</span>
              <input type="url" id="set-public-url" name="publicBaseUrl" placeholder="https://sms.finenumbers.com" />
            </label>
          </div>

          <div class="fn-form-grid-2">
            <div class="fn-field">
              <span>URL вебхука статусов доставки (dlr-url)</span>
              <div class="fn-code-row">
                <code id="set-dlr-url">—</code>
              </div>
              <span class="fn-field-hint" id="set-runexis-dlr">В Runexis: —</span>
            </div>
            <div class="fn-field">
              <span>URL вебхука входящих SMS (hook-url)</span>
              <div class="fn-code-row">
                <code id="set-inbound-url">—</code>
              </div>
              <span class="fn-field-hint" id="set-runexis-hook">В Runexis: —</span>
            </div>
          </div>

          <div class="fn-actions-row">
            <button type="submit" class="fn-btn-yellow" id="save-sync-btn">Сохранить синхронизацию</button>
            <button type="button" class="outline" id="apply-webhooks-btn">Применить вебхуки в Runexis</button>
            <button type="button" class="outline" id="regen-secret-btn">Перегенерировать секрет</button>
          </div>
        </form>

        <hr style="border:0;border-top:1px solid var(--fn-border);margin:4px 0" />

        <div class="fn-actions-row">
          <button type="button" class="fn-btn-dark fn-btn-sm" id="manual-sync-numbers">Синхронизировать номера</button>
          <button type="button" class="fn-btn-dark fn-btn-sm" id="manual-sync-stats">Синхронизировать статистику и входящие</button>
          <button type="button" class="outline fn-btn-sm" id="manual-expire-holds">Проверить просроченные холды</button>
        </div>
      </article>

      <!-- Card 4: Monitoring -->
      <article class="card fn-form-stack">
        <div class="fn-card-header" style="margin-bottom:0">
          <div>
            <h2 class="fn-card-title">4. Мониторинг</h2>
            <p class="fn-card-desc">Состояние фоновых очередей pg-boss, сводка по статусам отправки и сырые логи вебхуков Runexis</p>
          </div>
        </div>

        <div class="fn-monitoring-grid">
          <div>
            <h3 class="fn-card-title" style="margin-bottom:8px">Очередь фоновых задач (pg-boss)</h3>
            <div class="fn-table-wrap">
              <table class="fn-table fn-table--fit">
                <thead>
                  <tr>
                    <th class="fn-col-stretch">Очередь</th>
                    <th>Ожидают</th>
                    <th>Активных</th>
                    <th>Завершено</th>
                    <th>Ошибок</th>
                  </tr>
                </thead>
                <tbody id="queue-health-tbody">
                  <tr><td colspan="5" class="fn-loading-state">Загрузка…</td></tr>
                </tbody>
              </table>
            </div>
          </div>

          <div>
            <h3 class="fn-card-title" style="margin-bottom:8px">Сводка по статусам отправки</h3>
            <div class="fn-table-wrap">
              <table class="fn-table fn-table--fit">
                <thead>
                  <tr>
                    <th class="fn-col-stretch">Статус</th>
                    <th>Количество</th>
                  </tr>
                </thead>
                <tbody id="outgoing-status-summary-tbody">
                  <tr><td colspan="2" class="fn-loading-state">Загрузка…</td></tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>

        <div>
          <div class="fn-card-header" style="margin-bottom:8px">
            <h3 class="fn-card-title">Последние сырые вебхуки (provider_webhook_logs)</h3>
            <button type="button" class="outline fn-btn-sm" id="webhook-logs-refresh">Обновить логи</button>
          </div>
          <div class="fn-table-wrap" id="webhook-logs-wrap">
            <table class="fn-table fn-table--fit">
              <thead>
                <tr>
                  <th>Время</th>
                  <th>Тип</th>
                  <th>Метод</th>
                  <th>Разбор</th>
                  <th class="fn-col-stretch">Payload</th>
                </tr>
              </thead>
              <tbody id="webhook-logs-tbody">
                <tr><td colspan="5" class="fn-loading-state">Загрузка…</td></tr>
              </tbody>
            </table>
          </div>
        </div>
      </article>
    </div>
  `;

  const reloadBtn = container.querySelector<HTMLButtonElement>('#settings-reload-btn')!;
  const passStatus = container.querySelector<HTMLElement>('#set-pass-status')!;
  const baseUrlInput = container.querySelector<HTMLInputElement>('#set-base-url')!;
  const emailInput = container.querySelector<HTMLInputElement>('#set-email')!;
  const passwordInput = container.querySelector<HTMLInputElement>('#set-password')!;
  const testConnBtn = container.querySelector<HTMLButtonElement>('#test-conn-btn')!;
  const testConnResult = container.querySelector<HTMLElement>('#test-conn-result')!;

  const ttlInput = container.querySelector<HTMLInputElement>('#set-ttl')!;
  const rateInput = container.querySelector<HTMLInputElement>('#set-rate')!;
  const maxRowsInput = container.querySelector<HTMLInputElement>('#set-max-rows')!;
  const maxPduInput = container.querySelector<HTMLInputElement>('#set-max-pdu')!;

  const pollSecInput = container.querySelector<HTMLInputElement>('#set-poll-sec')!;
  const numMinInput = container.querySelector<HTMLInputElement>('#set-num-min')!;
  const publicUrlInput = container.querySelector<HTMLInputElement>('#set-public-url')!;
  const dlrUrlCode = container.querySelector<HTMLElement>('#set-dlr-url')!;
  const inboundUrlCode = container.querySelector<HTMLElement>('#set-inbound-url')!;
  const runexisDlrHint = container.querySelector<HTMLElement>('#set-runexis-dlr')!;
  const runexisHookHint = container.querySelector<HTMLElement>('#set-runexis-hook')!;

  const queueTbody = container.querySelector<HTMLElement>('#queue-health-tbody')!;
  const statusSummaryTbody = container.querySelector<HTMLElement>('#outgoing-status-summary-tbody')!;
  const logsWrap = container.querySelector<HTMLElement>('#webhook-logs-wrap')!;
  const logsTbody = container.querySelector<HTMLElement>('#webhook-logs-tbody')!;

  type SettingsSection = 'all' | 'access' | 'limits' | 'sync' | 'webhooks';

  const getUrlOriginSafe = (rawUrl: string): string | null => {
    try {
      return new URL(rawUrl.trim()).origin;
    } catch {
      return null;
    }
  };

  const populateSettings = (s: SystemSettingsDto, section: SettingsSection = 'all') => {
    const hasRemotePayload =
      s.runexisWebhooksFetchError !== undefined ||
      s.runexisCurrentDlrUrl !== undefined ||
      s.runexisCurrentHookUrl !== undefined;

    const merged: SystemSettingsDto = {
      ...s,
      runexisCurrentDlrUrl: hasRemotePayload
        ? (s.runexisCurrentDlrUrl ?? null)
        : (settings?.runexisCurrentDlrUrl ?? null),
      runexisCurrentHookUrl: hasRemotePayload
        ? (s.runexisCurrentHookUrl ?? null)
        : (settings?.runexisCurrentHookUrl ?? null),
      runexisWebhooksFetchError: hasRemotePayload
        ? (s.runexisWebhooksFetchError ?? null)
        : (settings?.runexisWebhooksFetchError ?? null),
    };
    settings = merged;

    if (section === 'all' || section === 'access') {
      passStatus.innerHTML = merged.runexisPasswordSet
        ? `<span class="fn-status" data-variant="success">Пароль задан</span>`
        : `<span class="fn-status" data-variant="neutral">Пароль не задан</span>`;

      baseUrlInput.value = merged.runexisBaseUrl || 'https://didapi.runexis.ru';
      emailInput.value = merged.runexisEmail || '';
      passwordInput.value = '';
    }

    if (section === 'all' || section === 'limits') {
      ttlInput.value = String(merged.dlrTtlHours);
      rateInput.value = String(merged.sendRatePerSec);
      maxRowsInput.value = String(merged.maxXlsxRows);
      maxPduInput.value = String(merged.maxSmsPdu);
    }

    if (section === 'all' || section === 'sync') {
      pollSecInput.value = String(merged.pollIntervalSec);
      numMinInput.value = String(merged.numbersSyncIntervalMin);
      publicUrlInput.value = merged.publicBaseUrl || '';
    }

    if (section === 'all' || section === 'sync' || section === 'webhooks') {
      const base = (merged.publicBaseUrl || window.location.origin).replace(/\/+$/, '');
      dlrUrlCode.textContent =
        merged.dlrWebhookUrl || `${base}/api/hooks/delivery/${merged.webhookSecret}`;
      inboundUrlCode.textContent =
        merged.inboundWebhookUrl || `${base}/api/hooks/inbound/${merged.webhookSecret}`;

      if (merged.runexisWebhooksFetchError) {
        runexisDlrHint.textContent = `В Runexis: ошибка получения (${merged.runexisWebhooksFetchError})`;
        runexisDlrHint.style.color = 'var(--fn-danger)';
        runexisHookHint.textContent = `В Runexis: ошибка получения (${merged.runexisWebhooksFetchError})`;
        runexisHookHint.style.color = 'var(--fn-danger)';
      } else {
        runexisDlrHint.style.color = '';
        runexisHookHint.style.color = '';
        runexisDlrHint.textContent = merged.runexisCurrentDlrUrl
          ? `В Runexis: ${merged.runexisCurrentDlrUrl}`
          : 'В Runexis: API Runexis не возвращает текущий dlr-url (применяется через «Применить вебхуки в Runexis»)';
        runexisHookHint.textContent = `В Runexis: ${merged.runexisCurrentHookUrl || 'не задан'}`;
      }
    }
  };

  const loadRemoteWebhooks = async () => {
    if (destroyed) return;
    const seq = ++remoteWebhooksReqSeq;
    runexisDlrHint.style.color = '';
    runexisHookHint.style.color = '';
    runexisDlrHint.textContent = 'В Runexis: проверка…';
    runexisHookHint.textContent = 'В Runexis: проверка…';
    try {
      const remote = await apiRequest<RemoteWebhooksStatusDto>('/api/admin/settings/remote-webhooks');
      if (destroyed || seq !== remoteWebhooksReqSeq) return;
      if (settings) {
        populateSettings(
          {
            ...settings,
            runexisCurrentDlrUrl: remote.runexisCurrentDlrUrl,
            runexisCurrentHookUrl: remote.runexisCurrentHookUrl,
            runexisWebhooksFetchError: remote.runexisWebhooksFetchError,
          },
          'webhooks',
        );
      }
    } catch (err) {
      if (destroyed || seq !== remoteWebhooksReqSeq) return;
      if (settings) {
        populateSettings(
          {
            ...settings,
            runexisCurrentDlrUrl: null,
            runexisCurrentHookUrl: null,
            runexisWebhooksFetchError:
              err instanceof Error && err.message.trim()
                ? err.message.trim()
                : 'Не удалось получить настройки вебхуков из Runexis',
          },
          'webhooks',
        );
      }
    }
  };

  const loadSettings = async (section: SettingsSection = 'all') => {
    if (destroyed) return;
    const seq = ++settingsReqSeq;
    try {
      const s = await apiRequest<SystemSettingsDto>('/api/admin/settings?includeRemote=false');
      if (destroyed || seq !== settingsReqSeq) return;
      populateSettings(s, section);
      if (section === 'all' || section === 'webhooks') {
        void loadRemoteWebhooks();
      }
    } catch (err) {
      if (destroyed || seq !== settingsReqSeq) return;
      showToast('Не удалось загрузить настройки', 'danger');
      console.error(err);
    }
  };

  const loadQueueHealth = async (isBackground = false) => {
    if (destroyed) return;
    const seq = ++queueReqSeq;
    try {
      const qh = await apiRequest<QueueHealthDto>('/api/admin/settings/queue-health');
      if (destroyed || seq !== queueReqSeq) return;
      const queues = qh.queues ?? [];
      const summary = qh.outgoingStatusSummary ?? {
        queued: 0,
        sending: 0,
        sent: 0,
        delivered: 0,
        failed: 0,
        expired: 0,
      };
      hasActiveQueueJobs =
        queues.some((q) => q.created > 0 || q.active > 0) ||
        summary.queued > 0 ||
        summary.sending > 0 ||
        summary.sent > 0;
      const nextSig = JSON.stringify({ queues, summary });
      if (nextSig === lastQueueSig && lastQueueSig !== '') {
        return;
      }
      lastQueueSig = nextSig;

      if (queues.length === 0) {
        queueTbody.innerHTML = `<tr><td colspan="5" class="fn-empty-state">Нет активных очередей</td></tr>`;
      } else {
        queueTbody.innerHTML = queues
          .map((q) => {
            const desc = QUEUE_DESCRIPTIONS[q.name];
            return `
              <tr>
                <td class="fn-col-stretch"><code>${escapeHtml(q.name)}</code>${
                  desc ? ` <span class="fn-field-hint">(${escapeHtml(desc)})</span>` : ''
                }</td>
                <td class="tabular">${q.created}</td>
                <td class="tabular">${q.active}</td>
                <td class="tabular">${q.completed}</td>
                <td class="tabular" style="${q.failed > 0 ? 'color:var(--fn-danger);font-weight:600' : ''}">${q.failed}</td>
              </tr>
            `;
          })
          .join('');
      }

      const statusRows: Array<{ key: 'queued' | 'sending' | 'sent' | 'delivered' | 'failed' | 'expired'; count: number }> = [
        { key: 'queued', count: summary.queued },
        { key: 'sending', count: summary.sending },
        { key: 'sent', count: summary.sent },
        { key: 'delivered', count: summary.delivered },
        { key: 'failed', count: summary.failed },
        { key: 'expired', count: summary.expired },
      ];

      statusSummaryTbody.innerHTML = statusRows
        .map(
          (row) => `
            <tr>
              <td class="fn-col-stretch">${renderStatusBadge(row.key)}</td>
              <td class="tabular" style="font-weight:${row.count > 0 ? '600' : '400'}">${row.count}</td>
            </tr>
          `,
        )
        .join('');
    } catch (err) {
      if (destroyed || seq !== queueReqSeq) return;
      if (!isBackground && lastQueueSig === '') {
        queueTbody.innerHTML = `<tr><td colspan="5" class="fn-empty-state">Не удалось получить состояние очередей</td></tr>`;
        statusSummaryTbody.innerHTML = `<tr><td colspan="2" class="fn-empty-state">Не удалось загрузить сводку</td></tr>`;
      }
      if (isBackground) throw err;
    }
  };

  const logsTable = createCursorInfiniteTable<ProviderWebhookLogDto>({
    tbody: logsTbody,
    tableWrap: logsWrap,
    colSpan: 5,
    pageSize: 30,
    emptyText: 'Вебхуки ещё не поступали',
    errorText: 'Не удалось загрузить логи вебхуков',
    loadingText: 'Загрузка…',
    getId: (l) => String(l.id),
    getItemSignature: (l) => [l.id, l.parsedOk, l.processingError],
    fetchPage: ({ cursor, limit }) =>
      apiRequest<PaginatedResponse<ProviderWebhookLogDto>>(
        `/api/admin/settings/webhook-logs${buildQuery({ limit, cursor: cursor ?? undefined })}`,
      ),
    renderRow: (log) => `
      <tr>
        <td class="tabular" style="white-space:nowrap">${escapeHtml(formatDateTime(log.createdAt))}</td>
        <td><code>${escapeHtml(log.hookType)}</code></td>
        <td>${escapeHtml(log.method)}</td>
        <td>
          ${
            log.parsedOk
              ? `<span class="fn-status" data-variant="success">OK</span>`
              : `<span class="fn-status" data-variant="danger">Ошибка</span>`
          }
        </td>
        <td class="fn-col-stretch">
          <button type="button" class="outline fn-btn-sm" data-view-hook="${log.id}">Просмотр JSON</button>
        </td>
      </tr>
    `,
  });

  logsTbody.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-view-hook]');
    if (!btn) return;
    const found = logsTable.getItems().find((l) => l.id === Number(btn.dataset.viewHook));
    if (!found) return;
    openDialog(
      'admin-dialog',
      `Вебхук #${found.id} (${found.hookType})`,
      `
        <div class="fn-form-stack">
          ${
            found.processingError
              ? `<div class="fn-alert" data-variant="danger">${escapeHtml(found.processingError)}</div>`
              : ''
          }
          <div><strong>Payload:</strong></div>
          <pre class="fn-pre-box">${escapeHtml(JSON.stringify(found.payload, null, 2))}</pre>
          <div><strong>Headers:</strong></div>
          <pre class="fn-pre-box">${escapeHtml(JSON.stringify(found.headers, null, 2))}</pre>
        </div>
      `,
    );
  });

  const monitoringPoller = createAutoRefresh({
    task: async (isBackground) => {
      await Promise.all([loadQueueHealth(isBackground), logsTable.refresh(isBackground)]);
    },
    fastIntervalMs: 4_000,
    idleIntervalMs: 10_000,
    isHot: () => hasActiveQueueJobs,
  });

  // Save Card 1: Runexis access
  const submitRunexisAccess = async (body: Record<string, unknown>, hadPasswordBefore: boolean) => {
    try {
      const updated = await apiRequest<SystemSettingsDto>('/api/admin/settings', {
        method: 'PUT',
        body,
      });
      if (destroyed) return;
      populateSettings(updated, 'access');
      if (hadPasswordBefore && !updated.runexisPasswordSet) {
        showToast(
          'Домен Base URL изменён — сохранённый пароль Runexis сброшен из соображений безопасности. Введите пароль заново.',
          'warning',
        );
      } else {
        showToast('Настройки доступа Runexis сохранены', 'success');
      }
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : 'Ошибка сохранения настроек', 'danger');
    }
  };

  bindGuardedSubmit(
    container.querySelector<HTMLFormElement>('#form-runexis-access'),
    async () => {
      const nextBaseUrl = baseUrlInput.value.trim();
      const hasNewPassword = passwordInput.value.trim().length > 0;
      const body: Record<string, unknown> = {
        runexisBaseUrl: nextBaseUrl,
        runexisEmail: emailInput.value.trim(),
      };
      if (hasNewPassword) {
        body.runexisPassword = passwordInput.value;
      }

      const prevOrigin = settings?.runexisBaseUrl ? getUrlOriginSafe(settings.runexisBaseUrl) : null;
      const nextOrigin = getUrlOriginSafe(nextBaseUrl);
      const originChanged = Boolean(prevOrigin && nextOrigin && prevOrigin !== nextOrigin);
      const hadPasswordBefore = Boolean(settings?.runexisPasswordSet);

      if (originChanged && hadPasswordBefore && !hasNewPassword) {
        const dialog = openDialog(
          'admin-dialog',
          'Смена домена Runexis сбросит пароль',
          `
            <div class="fn-form-stack">
              <div class="fn-alert" data-variant="warning">
                Вы изменили домен Base URL с <code>${escapeHtml(prevOrigin)}</code> на <code>${escapeHtml(nextOrigin)}</code>, не указав новый пароль.
                Для защиты учётных данных сервер <strong>сбросит текущий сохранённый пароль Runexis</strong>, и отправка SMS остановится до ввода пароля.
              </div>
              <div class="fn-actions-row" style="justify-content:flex-end;margin-top:6px">
                <button type="button" class="outline" data-close-dialog>Отмена</button>
                <button type="button" class="fn-btn-danger" id="confirm-origin-reset-btn">Сохранить и сбросить пароль</button>
              </div>
            </div>
          `,
        );
        const dialogToken = getDialogToken('admin-dialog');
        const confirmBtn = dialog?.querySelector<HTMLButtonElement>('#confirm-origin-reset-btn');
        bindGuardedClick(
          confirmBtn,
          async () => {
            await submitRunexisAccess(body, hadPasswordBefore);
            closeDialog('admin-dialog', dialogToken);
          },
          'Сохранение…',
        );
        return;
      }

      await submitRunexisAccess(body, hadPasswordBefore);
    },
    'Сохранение…',
  );

  // Test connection
  testConnBtn.addEventListener('click', async () => {
    testConnBtn.disabled = true;
    testConnBtn.textContent = 'Проверка…';
    testConnResult.hidden = true;
    try {
      const res = await apiRequest<TestConnectionResponse>('/api/admin/settings/test-connection', {
        method: 'POST',
      });
      if (destroyed) return;
      testConnResult.hidden = false;
      testConnResult.dataset.variant = res.ok ? 'success' : 'danger';
      testConnResult.innerHTML = `
        <strong>${res.ok ? 'Подключение успешно' : 'Ошибка подключения'}:</strong>
        ${escapeHtml(res.message)}
        ${res.accountEmail ? ` · Аккаунт: ${escapeHtml(res.accountEmail)}` : ''}
        ${res.tokenExpiresAt ? ` · Токен до: ${escapeHtml(formatDateTime(res.tokenExpiresAt))}` : ''}
      `;
    } catch (err) {
      if (destroyed) return;
      testConnResult.hidden = false;
      testConnResult.dataset.variant = 'danger';
      testConnResult.textContent = err instanceof ApiError ? err.message : 'Ошибка проверки подключения';
    } finally {
      if (!destroyed && testConnBtn.isConnected) {
        testConnBtn.disabled = false;
        testConnBtn.textContent = 'Проверить подключение';
      }
    }
  });

  // Save Card 2: Billing & limits
  bindGuardedSubmit(
    container.querySelector<HTMLFormElement>('#form-billing-limits'),
    async () => {
      try {
        const updated = await apiRequest<SystemSettingsDto>('/api/admin/settings', {
          method: 'PUT',
          body: {
            dlrTtlHours: Number(ttlInput.value),
            sendRatePerSec: Number(rateInput.value),
            maxXlsxRows: Number(maxRowsInput.value),
            maxSmsPdu: Number(maxPduInput.value),
          },
        });
        if (destroyed) return;
        populateSettings(updated, 'limits');
        showToast('Параметры биллинга и лимитов сохранены', 'success');
      } catch (err) {
        showToast(err instanceof ApiError ? err.message : 'Ошибка сохранения лимитов', 'danger');
      }
    },
    'Сохранение…',
  );

  // Save Card 3: Sync & Webhooks
  bindGuardedSubmit(
    container.querySelector<HTMLFormElement>('#form-sync-webhooks'),
    async () => {
      try {
        const updated = await apiRequest<SystemSettingsDto>('/api/admin/settings', {
          method: 'PUT',
          body: {
            pollIntervalSec: Number(pollSecInput.value),
            numbersSyncIntervalMin: Number(numMinInput.value),
            publicBaseUrl: publicUrlInput.value.trim(),
          },
        });
        if (destroyed) return;
        populateSettings(updated, 'sync');
        showToast('Настройки синхронизации сохранены', 'success');
      } catch (err) {
        showToast(err instanceof ApiError ? err.message : 'Ошибка сохранения синхронизации', 'danger');
      }
    },
    'Сохранение…',
  );

  container.querySelector<HTMLButtonElement>('#apply-webhooks-btn')!.addEventListener('click', () => {
    if (!settings?.publicBaseUrl?.trim()) {
      showToast('Сначала укажите и сохраните «Публичный URL сервиса»', 'warning');
      return;
    }

    const nextDlr = dlrUrlCode.textContent || '—';
    const nextHook = inboundUrlCode.textContent || '—';
    const curDlr = settings.runexisWebhooksFetchError
      ? `ошибка получения (${settings.runexisWebhooksFetchError})`
      : settings.runexisCurrentDlrUrl || 'не возвращается API Runexis (будет перезаписан)';
    const curHook = settings.runexisWebhooksFetchError
      ? `ошибка получения (${settings.runexisWebhooksFetchError})`
      : settings.runexisCurrentHookUrl || 'не задан';

    const dialog = openDialog(
      'admin-dialog',
      'Применить глобальные вебхуки в Runexis?',
      `
        <div class="fn-form-stack">
          <div class="fn-alert" data-variant="warning">
            Это действие <strong>перезапишет глобальные</strong> <code>dlr-url</code> и <code>hook-url</code> для всего аккаунта Runexis.
            Если на этом аккаунте ещё работает старый сервис, он перестанет получать входящие SMS и отчёты о доставке.
          </div>
          <div class="fn-field">
            <span>Текущие URL в Runexis</span>
            <pre class="fn-pre-box">dlr-url:  ${escapeHtml(curDlr)}\nhook-url: ${escapeHtml(curHook)}</pre>
          </div>
          <div class="fn-field">
            <span>Будут установлены глобально</span>
            <pre class="fn-pre-box">dlr-url:  ${escapeHtml(nextDlr)}\nhook-url: ${escapeHtml(nextHook)}</pre>
          </div>
          <div class="fn-actions-row" style="justify-content:flex-end;margin-top:6px">
            <button type="button" class="outline" data-close-dialog>Отмена</button>
            <button type="button" class="fn-btn-yellow" id="confirm-apply-webhooks-btn">Применить глобально</button>
          </div>
        </div>
      `,
    );

    const dialogToken = getDialogToken('admin-dialog');
    const confirmBtn = dialog?.querySelector<HTMLButtonElement>('#confirm-apply-webhooks-btn');
    bindGuardedClick(
      confirmBtn,
      async () => {
        try {
          await apiRequest('/api/admin/settings/apply-webhooks', { method: 'POST' });
          closeDialog('admin-dialog', dialogToken);
          showToast('Глобальные вебхуки применены в Runexis', 'success');
          if (!destroyed) {
            await loadSettings('webhooks');
          }
        } catch (err) {
          showToast(err instanceof ApiError ? err.message : 'Ошибка применения вебхуков', 'danger');
        }
      },
      'Применение…',
    );
  });

  container.querySelector<HTMLButtonElement>('#regen-secret-btn')!.addEventListener('click', () => {
    const dialog = openDialog(
      'admin-dialog',
      'Перегенерировать секрет вебхуков?',
      `
        <div class="fn-form-stack">
          <div class="fn-alert" data-variant="warning">
            Текущие URL вебхуков доставки и входящих SMS <strong>немедленно перестанут приниматься</strong> (HTTP 403).
            После перегенерации потребуется повторно нажать «Применить глобальные вебхуки в Runexis».
          </div>
          <div class="fn-actions-row" style="justify-content:flex-end;margin-top:6px">
            <button type="button" class="outline" data-close-dialog>Отмена</button>
            <button type="button" class="fn-btn-danger" id="confirm-regen-secret-btn">Перегенерировать секрет</button>
          </div>
        </div>
      `,
    );

    const dialogToken = getDialogToken('admin-dialog');
    const confirmBtn = dialog?.querySelector<HTMLButtonElement>('#confirm-regen-secret-btn');
    bindGuardedClick(
      confirmBtn,
      async () => {
        try {
          const updated = await apiRequest<SystemSettingsDto>('/api/admin/settings/regenerate-webhook-secret', {
            method: 'POST',
          });
          closeDialog('admin-dialog', dialogToken);
          if (!destroyed) {
            if (updated && updated.webhookSecret) {
              populateSettings(updated, 'webhooks');
            } else {
              await loadSettings('webhooks');
            }
          }
          showToast('Секрет вебхуков перегенерирован. Не забудьте применить новые URL в Runexis.', 'success');
        } catch (err) {
          showToast(err instanceof ApiError ? err.message : 'Ошибка перегенерации секрета', 'danger');
        }
      },
      'Перегенерация…',
    );
  });

  bindGuardedClick(
    container.querySelector<HTMLButtonElement>('#manual-sync-numbers'),
    async () => {
      try {
        const res = await apiRequest<{ smsEnabledCount?: number; syncedCount?: number; synced?: number }>(
          '/api/admin/numbers/sync',
          { method: 'POST' },
        );
        const count = res.smsEnabledCount ?? res.syncedCount ?? res.synced ?? 0;
        showToast(`Синхронизировано SMS-номеров: ${count}`, 'success');
        void loadQueueHealth(true).catch(() => {});
      } catch (err) {
        showToast(err instanceof ApiError ? err.message : 'Ошибка синхронизации номеров', 'danger');
      }
    },
    'Синхронизация…',
  );

  bindGuardedClick(
    container.querySelector<HTMLButtonElement>('#manual-sync-stats'),
    async () => {
      try {
        await apiRequest('/api/admin/settings/sync-statistics', { method: 'POST' });
        showToast('Статистика и входящие SMS синхронизированы', 'success');
        void Promise.all([loadQueueHealth(true).catch(() => {}), logsTable.refresh(true).catch(() => {})]);
      } catch (err) {
        showToast(err instanceof ApiError ? err.message : 'Ошибка синхронизации статистики', 'danger');
      }
    },
    'Синхронизация…',
  );

  bindGuardedClick(
    container.querySelector<HTMLButtonElement>('#manual-expire-holds'),
    async () => {
      try {
        const res = await apiRequest<{ expired?: number; released?: number }>(
          '/api/admin/settings/expire-holds',
          { method: 'POST' },
        );
        const count = res.expired ?? res.released ?? 0;
        showToast(`Проверка холдов завершена (возвращено: ${count})`, 'success');
        void loadQueueHealth(true).catch(() => {});
      } catch (err) {
        showToast(err instanceof ApiError ? err.message : 'Ошибка проверки холдов', 'danger');
      }
    },
    'Проверка…',
  );

  container.querySelector<HTMLButtonElement>('#webhook-logs-refresh')!.addEventListener('click', () => {
    void logsTable
      .reset({ showLoading: false })
      .catch(() => {})
      .then(() => monitoringPoller.reschedule());
  });

  reloadBtn.addEventListener('click', () => {
    lastQueueSig = '';
    void Promise.all([
      loadSettings(),
      loadQueueHealth(false),
      logsTable.reset({ showLoading: false }).catch(() => {}),
    ]).then(() => monitoringPoller.reschedule());
  });

  void Promise.all([
    loadSettings(),
    loadQueueHealth(false),
    logsTable.reset({ showLoading: true }).catch(() => {}),
  ]).then(() => monitoringPoller.start(false));

  return () => {
    destroyed = true;
    settingsReqSeq += 1;
    remoteWebhooksReqSeq += 1;
    queueReqSeq += 1;
    monitoringPoller.stop();
    logsTable.destroy();
    void settings;
  };
}
