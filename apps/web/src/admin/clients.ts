import {
  formatKopeks,
  formatPhoneDisplay,
  rubToKopeks,
  type AdminClientDeleteSummaryDto,
  type AdminClientDto,
  type AdminDeleteClientResponse,
  type AdminImpersonateResponse,
  type AdminNumberDto,
  type AdminTariffDto,
} from '@finenumbers/shared';
import { apiRequest, ApiError } from '../lib/api';
import { createAutoRefresh } from '../lib/auto-refresh';
import {
  bindGuardedSubmit,
  closeDialog,
  escapeHtml,
  getDialogToken,
  isDialogTokenCurrent,
  openDialog,
  showToast,
} from '../lib/dom';
import { createClientChunkedTable } from '../lib/infinite-list';
import type { AdminAppContext } from './main';

export function mountAdminClients(container: HTMLElement, _ctx: AdminAppContext): () => void {
  let clients: AdminClientDto[] = [];
  let tariffs: AdminTariffDto[] = [];
  let numbers: AdminNumberDto[] = [];
  let isLoading = true;
  let destroyed = false;
  let lastClientsSig = '';
  let clientsReqSeq = 0;
  let fetchAllSeq = 0;
  let numbersDialogSeq = 0;
  let numbersDialogAbort: AbortController | null = null;
  let deleteDialogSeq = 0;
  let deleteSummaryAbort: AbortController | null = null;

  const dialogEl = document.getElementById('admin-dialog') as HTMLDialogElement | null;

  container.innerHTML = `
    <div class="fn-page-header">
      <div>
        <h1 class="fn-page-title">Клиенты</h1>
        <p class="fn-page-subtitle">Управление клиентскими аккаунтами, тарифами, назначенными номерами и доступом</p>
      </div>
      <div class="fn-actions-row">
        <button type="button" class="outline fn-btn-sm" id="clients-refresh">Обновить</button>
        <button type="button" class="fn-btn-yellow" id="clients-create-btn">+ Создать клиента</button>
      </div>
    </div>

    <article class="card">
      <div class="fn-table-wrap" id="admin-clients-wrap">
        <table class="fn-table fn-table--fit">
          <thead>
            <tr>
              <th>Компания / Пользователь</th>
              <th>Тариф</th>
              <th>Назначенные номера</th>
              <th>Баланс / Резерв</th>
              <th>Статус</th>
              <th class="fn-col-stretch">Действия</th>
            </tr>
          </thead>
          <tbody id="admin-clients-tbody">
            <tr><td colspan="6" class="fn-loading-state">Загрузка клиентов…</td></tr>
          </tbody>
        </table>
      </div>
    </article>
  `;

  const tableWrap = container.querySelector<HTMLElement>('#admin-clients-wrap')!;
  const tbody = container.querySelector<HTMLElement>('#admin-clients-tbody')!;
  const refreshBtn = container.querySelector<HTMLButtonElement>('#clients-refresh')!;
  const createBtn = container.querySelector<HTMLButtonElement>('#clients-create-btn')!;

  const clientsTable = createClientChunkedTable<AdminClientDto>({
    tbody,
    tableWrap,
    colSpan: 6,
    chunkSize: 50,
    emptyText: 'Клиентов пока нет. Нажмите «+ Создать клиента».',
    renderRow: (c) => {
      const userInfo = c.users
        .map((u) => `${escapeHtml(u.fullName || u.email)} (${escapeHtml(u.email)})`)
        .join('<br/>');
      const assignedNumbersHtml =
        c.numbers.length > 0
          ? `<div class="fn-assigned-numbers tabular">${c.numbers
              .map(
                (n) =>
                  `<div class="fn-assigned-number">${escapeHtml(formatPhoneDisplay(n))}</div>`,
              )
              .join('')}</div>`
          : `<span class="fn-field-hint">Не назначены</span>`;
      const canImpersonate = c.isActive && c.users.some((u) => u.isActive);
      const impersonateTitle = !c.isActive
        ? 'Клиент заблокирован — сначала активируйте его'
        : !c.users.some((u) => u.isActive)
          ? 'У клиента нет активных пользователей'
          : 'Открыть клиентский кабинет от имени администратора';

      return `
        <tr>
          <td>
            <div style="font-weight:600">${escapeHtml(c.companyName)}</div>
            <div class="fn-field-hint">${escapeHtml(c.contactName)}</div>
            ${userInfo ? `<div class="fn-field-hint" style="margin-top:3px">${userInfo}</div>` : ''}
          </td>
          <td>
            <div style="font-weight:500">${escapeHtml(c.tariffName)}</div>
            <div class="fn-field-hint tabular">${escapeHtml(formatKopeks(c.priceRuKopeks))}/PDU</div>
          </td>
          <td>${assignedNumbersHtml}</td>
          <td class="tabular">
            <div style="font-weight:600">${escapeHtml(formatKopeks(c.balanceKopeks))}</div>
            <div class="fn-field-hint">Доступно: ${escapeHtml(formatKopeks(c.availableKopeks))}</div>
            ${
              c.heldKopeks > 0
                ? `<div class="fn-field-hint" style="color:var(--fn-warning)">В резерве: ${escapeHtml(formatKopeks(c.heldKopeks))}</div>`
                : ''
            }
          </td>
          <td>
            ${
              c.isActive
                ? `<span class="fn-status" data-variant="success">Активен</span>`
                : `<span class="fn-status" data-variant="danger">Заблокирован</span>`
            }
          </td>
          <td class="fn-col-stretch">
            <div class="fn-actions-row">
              <button type="button" class="fn-btn-dark fn-btn-sm" data-action="impersonate" data-id="${c.id}" ${
                canImpersonate ? '' : 'disabled'
              } title="${escapeHtml(impersonateTitle)}">Кабинет</button>
              <button type="button" class="fn-btn-yellow fn-btn-sm" data-action="topup" data-id="${c.id}">Пополнить</button>
              <button type="button" class="outline fn-btn-sm" data-action="numbers" data-id="${c.id}">Номера</button>
              <button type="button" class="outline fn-btn-sm" data-action="edit" data-id="${c.id}">Изм.</button>
              <button type="button" class="outline fn-btn-sm" data-action="password" data-id="${c.id}">Пароль</button>
              <button type="button" class="fn-btn-danger fn-btn-sm" data-action="delete" data-id="${c.id}" title="Полностью удалить клиента и все связанные данные">Удалить</button>
            </div>
          </td>
        </tr>
      `;
    },
  });

  tbody.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-action]');
    if (!btn) return;
    const id = Number(btn.dataset.id);
    const client = clients.find((c) => c.id === id);
    if (!client) return;
    const action = btn.dataset.action;
    if (action === 'impersonate') openImpersonateDialog(client);
    else if (action === 'edit') openEditDialog(client);
    else if (action === 'numbers') void openNumbersDialog(client);
    else if (action === 'topup') openTopupDialog(client);
    else if (action === 'password') openPasswordDialog(client);
    else if (action === 'delete') void openDeleteDialog(client);
  });

  const computeClientsSig = (list: AdminClientDto[]): string =>
    JSON.stringify(
      list.map((c) => [
        c.id,
        c.companyName,
        c.contactName,
        c.tariffId,
        c.tariffName,
        c.priceRuKopeks,
        c.balanceKopeks,
        c.heldKopeks,
        c.availableKopeks,
        c.isActive,
        c.numbers,
        c.users.map((u) => [u.id, u.email, u.fullName, u.isActive]),
      ]),
    );

  const fetchClientsOnly = async (isBackground = true) => {
    // Do not race with an active full reload (clients + tariffs + numbers)
    if (destroyed || isLoading) return;
    const seq = ++clientsReqSeq;
    try {
      const clientsRes = await apiRequest<AdminClientDto[] | { items: AdminClientDto[] }>(
        '/api/admin/clients',
      );
      if (destroyed || seq !== clientsReqSeq || isLoading) return;
      const nextClients = Array.isArray(clientsRes) ? clientsRes : clientsRes.items ?? [];
      const nextSig = computeClientsSig(nextClients);
      clients = nextClients;
      if (nextSig === lastClientsSig && lastClientsSig !== '') {
        return;
      }
      const hadPrev = lastClientsSig !== '';
      lastClientsSig = nextSig;
      renderTable(isBackground && hadPrev);
    } catch (err) {
      if (destroyed) return;
      if (!isBackground && lastClientsSig === '') {
        tbody.innerHTML = `<tr><td colspan="6" class="fn-empty-state">Не удалось загрузить клиентов</td></tr>`;
      }
      console.error(err);
      if (isBackground) throw err;
    }
  };

  const fetchAll = async () => {
    if (destroyed) return;
    const seq = ++fetchAllSeq;
    // Invalidate any in-flight background fetchClientsOnly request
    clientsReqSeq += 1;
    isLoading = true;
    try {
      const [clientsRes, tariffsRes, numbersRes] = await Promise.all([
        apiRequest<AdminClientDto[] | { items: AdminClientDto[] }>('/api/admin/clients'),
        apiRequest<AdminTariffDto[] | { items: AdminTariffDto[] }>('/api/admin/tariffs'),
        apiRequest<AdminNumberDto[] | { items: AdminNumberDto[] }>('/api/admin/numbers'),
      ]);
      if (destroyed || seq !== fetchAllSeq) return;
      clients = Array.isArray(clientsRes) ? clientsRes : clientsRes.items ?? [];
      tariffs = Array.isArray(tariffsRes) ? tariffsRes : tariffsRes.items ?? [];
      numbers = Array.isArray(numbersRes) ? numbersRes : numbersRes.items ?? [];
      const hadPrev = lastClientsSig !== '';
      lastClientsSig = computeClientsSig(clients);
      renderTable(hadPrev);
    } catch (err) {
      if (destroyed) return;
      if (seq === fetchAllSeq && lastClientsSig === '') {
        tbody.innerHTML = `<tr><td colspan="6" class="fn-empty-state">Не удалось загрузить клиентов</td></tr>`;
      }
      console.error(err);
    } finally {
      if (seq === fetchAllSeq) {
        isLoading = false;
      }
    }
  };

  const renderTable = (preserveRenderedCount = false) => {
    clientsTable.setItems(clients, { preserveRenderedCount });
  };

  const openCreateDialog = () => {
    if (isLoading) {
      showToast('Загрузка списка тарифов и SMS-номеров, подождите…', 'info');
      return;
    }

    const activeTariffs = tariffs.filter((t) => t.isActive);
    const freeNumbers = numbers.filter((n) => n.assignedClientId === null);

    if (activeTariffs.length === 0) {
      showToast('Сначала создайте хотя бы один активный тариф в разделе «Тарифы»', 'warning');
      return;
    }

    const dialog = openDialog(
      'admin-dialog',
      'Создание клиента',
      `
        <form id="create-client-form" class="fn-form-stack">
          <div class="fn-form-grid-2">
            <label class="fn-field">
              <span>Компания *</span>
              <input type="text" name="companyName" required placeholder="ООО Ромашка" />
            </label>
            <label class="fn-field">
              <span>Контактное лицо *</span>
              <input type="text" name="contactName" required placeholder="Иван Петров" />
            </label>
          </div>
          <div class="fn-form-grid-2">
            <label class="fn-field">
              <span>Email для входа *</span>
              <input type="email" name="email" required placeholder="client@company.ru" />
            </label>
            <label class="fn-field">
              <span>Пароль (мин. 8 симв.) *</span>
              <input type="password" name="password" required minlength="8" placeholder="••••••••" />
            </label>
          </div>
          <div class="fn-form-grid-2">
            <label class="fn-field">
              <span>Тариф *</span>
              <select name="tariffId" required>
                ${activeTariffs
                  .map(
                    (t) =>
                      `<option value="${t.id}">${escapeHtml(t.name)} (${escapeHtml(formatKopeks(t.priceRuKopeks))}/PDU)</option>`,
                  )
                  .join('')}
              </select>
            </label>
            <label class="fn-field">
              <span>Стартовый баланс (₽)</span>
              <input type="text" name="initialBalanceRub" value="0" placeholder="1000" />
            </label>
          </div>
          <label class="fn-field">
            <span>Комментарий к стартовому балансу</span>
            <input type="text" name="initialBalanceComment" placeholder="Первичное пополнение" />
          </label>
          <div class="fn-field">
            <span>Назначить свободные SMS-номера</span>
            ${
              freeNumbers.length === 0
                ? `<div class="fn-field-hint">Нет свободных номеров с поддержкой исходящих SMS. Синхронизируйте их в разделе «Номера».</div>`
                : `<div style="max-height:140px;overflow-y:auto;border:1px solid var(--fn-border);border-radius:8px;padding:8px 10px;display:flex;flex-direction:column;gap:6px">
                    ${freeNumbers
                      .map(
                        (n) => `
                          <label class="fn-checkbox-label">
                            <input type="checkbox" name="numbers" value="${escapeHtml(n.phoneNumber)}" />
                            <span class="tabular" style="white-space:nowrap">${escapeHtml(formatPhoneDisplay(n.phoneNumber))}</span>
                            <span class="fn-field-hint">
                              ${escapeHtml(n.garTerritory || n.cityName || n.regionName || '')}
                              · SMS: ${n.smsDomOut ? 'РФ ✓' : 'РФ ✗'} / ${n.smsIntOut ? 'МН ✓' : 'МН ✗'}
                            </span>
                          </label>
                        `,
                      )
                      .join('')}
                  </div>`
            }
          </div>
          <div class="fn-actions-row" style="justify-content:flex-end;margin-top:6px">
            <button type="button" class="outline" data-close-dialog>Отмена</button>
            <button type="submit" class="fn-btn-yellow">Создать</button>
          </div>
        </form>
      `,
    );

    const dialogToken = getDialogToken('admin-dialog');
    const form = dialog?.querySelector<HTMLFormElement>('#create-client-form');
    bindGuardedSubmit(
      form,
      async () => {
        const fd = new FormData(form!);
        const selectedNums = fd.getAll('numbers').map(String);
        const rubRaw = String(fd.get('initialBalanceRub') ?? '0').trim() || '0';

        let initialBalanceKopeks = 0;
        try {
          initialBalanceKopeks = rubToKopeks(rubRaw);
        } catch {
          showToast('Некорректная сумма стартового баланса', 'danger');
          return;
        }
        if (initialBalanceKopeks < 0) {
          showToast('Стартовый баланс не может быть отрицательным', 'danger');
          return;
        }

        try {
          await apiRequest('/api/admin/clients', {
            method: 'POST',
            body: {
              companyName: String(fd.get('companyName') ?? '').trim(),
              contactName: String(fd.get('contactName') ?? '').trim(),
              fullName: String(fd.get('contactName') ?? '').trim(),
              email: String(fd.get('email') ?? '').trim(),
              password: String(fd.get('password') ?? ''),
              tariffId: Number(fd.get('tariffId')),
              numbers: selectedNums,
              initialBalanceKopeks,
              initialBalanceComment: String(fd.get('initialBalanceComment') ?? '').trim() || undefined,
            },
          });
          closeDialog('admin-dialog', dialogToken);
          showToast('Клиент создан', 'success');
          if (!destroyed) {
            await fetchAll();
          }
        } catch (err) {
          showToast(err instanceof ApiError ? err.message : 'Ошибка создания клиента', 'danger');
        }
      },
      'Создание…',
    );
  };

  const openEditDialog = (client: AdminClientDto) => {
    const selectableTariffs = tariffs.filter((t) => t.isActive || t.id === client.tariffId);
    const dialog = openDialog(
      'admin-dialog',
      `Редактировать: ${client.companyName}`,
      `
        <form id="edit-client-form" class="fn-form-stack">
          <label class="fn-field">
            <span>Компания</span>
            <input type="text" name="companyName" value="${escapeHtml(client.companyName)}" required />
          </label>
          <label class="fn-field">
            <span>Контактное лицо</span>
            <input type="text" name="contactName" value="${escapeHtml(client.contactName)}" required />
          </label>
          <label class="fn-field">
            <span>Тариф</span>
            <select name="tariffId" required>
              ${selectableTariffs
                .map(
                  (t) =>
                    `<option value="${t.id}" ${t.id === client.tariffId ? 'selected' : ''}>${escapeHtml(t.name)} (${escapeHtml(formatKopeks(t.priceRuKopeks))}/PDU)${t.isActive ? '' : ' — архивный'}</option>`,
                )
                .join('')}
            </select>
          </label>
          <label class="fn-checkbox-label">
            <input type="checkbox" name="isActive" ${client.isActive ? 'checked' : ''} />
            <span>Клиент активен (может входить и отправлять SMS)</span>
          </label>
          <div class="fn-actions-row" style="justify-content:flex-end;margin-top:6px">
            <button type="button" class="outline" data-close-dialog>Отмена</button>
            <button type="submit" class="fn-btn-yellow">Сохранить</button>
          </div>
        </form>
      `,
    );

    const dialogToken = getDialogToken('admin-dialog');
    const form = dialog?.querySelector<HTMLFormElement>('#edit-client-form');
    bindGuardedSubmit(
      form,
      async () => {
        const fd = new FormData(form!);
        try {
          await apiRequest(`/api/admin/clients/${client.id}`, {
            method: 'PATCH',
            body: {
              companyName: String(fd.get('companyName') ?? '').trim(),
              contactName: String(fd.get('contactName') ?? '').trim(),
              tariffId: Number(fd.get('tariffId')),
              isActive: fd.get('isActive') === 'on',
            },
          });
          closeDialog('admin-dialog', dialogToken);
          showToast('Данные клиента обновлены', 'success');
          if (!destroyed) {
            await fetchAll();
          }
        } catch (err) {
          showToast(err instanceof ApiError ? err.message : 'Ошибка обновления клиента', 'danger');
        }
      },
      'Сохранение…',
    );
  };

  const openNumbersDialog = async (client: AdminClientDto) => {
    const seq = ++numbersDialogSeq;
    numbersDialogAbort?.abort();
    const controller = new AbortController();
    numbersDialogAbort = controller;

    const title = `Номера клиента: ${client.companyName}`;
    openDialog(
      'admin-dialog',
      title,
      `<div class="fn-loading-state">Загрузка актуального списка SMS-номеров…</div>`,
    );
    const loadingToken = getDialogToken('admin-dialog');

    let freshNumbers: AdminNumberDto[];
    let freshClient = client;
    try {
      const [numbersRes, clientsRes] = await Promise.all([
        apiRequest<AdminNumberDto[] | { items: AdminNumberDto[] }>('/api/admin/numbers', {
          signal: controller.signal,
        }),
        apiRequest<AdminClientDto[] | { items: AdminClientDto[] }>('/api/admin/clients', {
          signal: controller.signal,
        }),
      ]);
      if (
        destroyed ||
        seq !== numbersDialogSeq ||
        controller.signal.aborted ||
        !isDialogTokenCurrent('admin-dialog', loadingToken)
      ) {
        return;
      }
      freshNumbers = Array.isArray(numbersRes) ? numbersRes : numbersRes.items ?? [];
      numbers = freshNumbers;
      const freshClients = Array.isArray(clientsRes) ? clientsRes : clientsRes.items ?? [];
      const foundFresh = freshClients.find((c) => c.id === client.id);
      if (foundFresh) {
        freshClient = foundFresh;
      }
    } catch (err) {
      if (
        destroyed ||
        seq !== numbersDialogSeq ||
        controller.signal.aborted ||
        !isDialogTokenCurrent('admin-dialog', loadingToken)
      ) {
        return;
      }
      const msg = err instanceof ApiError ? err.message : 'Не удалось загрузить актуальный список номеров';
      openDialog(
        'admin-dialog',
        title,
        `
          <div class="fn-form-stack">
            <div class="fn-alert" data-variant="danger">${escapeHtml(msg)}</div>
            <div class="fn-actions-row" style="justify-content:flex-end">
              <button type="button" class="outline" data-close-dialog>Закрыть</button>
            </div>
          </div>
        `,
      );
      showToast(msg, 'danger');
      return;
    } finally {
      if (numbersDialogAbort === controller) {
        numbersDialogAbort = null;
      }
    }

    const eligible = freshNumbers.filter(
      (n) => n.assignedClientId === null || n.assignedClientId === freshClient.id,
    );
    const eligibleSet = new Set(eligible.map((n) => n.phoneNumber));
    const assignedSet = new Set(freshClient.numbers);
    const retainedOnlyNumbers = freshClient.numbers.filter((num) => !eligibleSet.has(num));

    const checkboxesHtml = [
      ...eligible.map(
        (n) => `
          <label class="fn-checkbox-label">
            <input type="checkbox" name="numbers" value="${escapeHtml(n.phoneNumber)}" ${
              assignedSet.has(n.phoneNumber) ? 'checked' : ''
            } />
            <span class="tabular" style="font-weight:600;white-space:nowrap">${escapeHtml(formatPhoneDisplay(n.phoneNumber))}</span>
            <span class="fn-field-hint">
              ${escapeHtml(n.garTerritory || n.cityName || n.regionName || '')}
              · SMS: ${n.smsDomOut ? 'РФ ✓' : 'РФ ✗'} / ${n.smsIntOut ? 'МН ✓' : 'МН ✗'} / ${n.smsIn ? 'Вх ✓' : 'Вх ✗'}
            </span>
          </label>
        `,
      ),
      ...retainedOnlyNumbers.map(
        (phoneNum) => `
          <label class="fn-checkbox-label">
            <input type="checkbox" name="numbers" value="${escapeHtml(phoneNum)}" checked />
            <span class="tabular" style="font-weight:600;white-space:nowrap">${escapeHtml(formatPhoneDisplay(phoneNum))}</span>
            <span class="fn-field-hint" style="color:var(--fn-warning)">
              исходящие SMS отключены в шлюзе — останется привязан, пока вы не снимете галочку
            </span>
          </label>
        `,
      ),
    ].join('');

    const dialog = openDialog(
      'admin-dialog',
      `Номера клиента: ${freshClient.companyName}`,
      `
        <form id="assign-numbers-form" class="fn-form-stack">
          <p class="fn-card-desc">Выберите SMS-номера, привязанные к этому клиенту. Доступны только номера с поддержкой исходящих SMS; один номер может принадлежать только одному активному клиенту.</p>
          ${
            eligible.length === 0 && retainedOnlyNumbers.length === 0
              ? `<div class="fn-alert" data-variant="warning">Нет доступных номеров с поддержкой отправки SMS. Синхронизируйте номера в разделе «Номера».</div>`
              : `<div style="max-height:260px;overflow-y:auto;border:1px solid var(--fn-border);border-radius:8px;padding:10px;display:flex;flex-direction:column;gap:8px">
                  ${checkboxesHtml}
                </div>`
          }
          <div class="fn-actions-row" style="justify-content:flex-end;margin-top:6px">
            <button type="button" class="outline" data-close-dialog>Отмена</button>
            <button type="submit" class="fn-btn-yellow">Сохранить номера</button>
          </div>
        </form>
      `,
    );

    const formToken = getDialogToken('admin-dialog');
    const form = dialog?.querySelector<HTMLFormElement>('#assign-numbers-form');
    bindGuardedSubmit(
      form,
      async () => {
        const fd = new FormData(form!);
        const selected = fd.getAll('numbers').map(String);
        try {
          await apiRequest(`/api/admin/clients/${freshClient.id}/numbers`, {
            method: 'PUT',
            body: { numbers: selected },
          });
          closeDialog('admin-dialog', formToken);
          showToast('Привязка номеров обновлена', 'success');
          if (!destroyed) {
            await fetchAll();
          }
        } catch (err) {
          showToast(err instanceof ApiError ? err.message : 'Ошибка привязки номеров', 'danger');
        }
      },
      'Сохранение…',
    );
  };

  const openTopupDialog = (client: AdminClientDto) => {
    const dialog = openDialog(
      'admin-dialog',
      `Пополнение баланса: ${client.companyName}`,
      `
        <form id="quick-topup-form" class="fn-form-stack">
          <div class="fn-field-hint">Текущий баланс: <strong>${escapeHtml(formatKopeks(client.balanceKopeks))}</strong></div>
          <label class="fn-field">
            <span>Сумма пополнения (₽) *</span>
            <input type="text" name="amountRub" required placeholder="1000" />
          </label>
          <label class="fn-field">
            <span>Комментарий (обязательно) *</span>
            <input type="text" name="comment" required placeholder="Оплата по счёту №123" />
          </label>
          <div class="fn-actions-row" style="justify-content:flex-end;margin-top:6px">
            <button type="button" class="outline" data-close-dialog>Отмена</button>
            <button type="submit" class="fn-btn-yellow">Пополнить</button>
          </div>
        </form>
      `,
    );

    const dialogToken = getDialogToken('admin-dialog');
    const form = dialog?.querySelector<HTMLFormElement>('#quick-topup-form');
    bindGuardedSubmit(
      form,
      async () => {
        const fd = new FormData(form!);
        let amountKopeks = 0;
        try {
          amountKopeks = rubToKopeks(String(fd.get('amountRub') ?? '').trim());
        } catch {
          showToast('Некорректная сумма', 'danger');
          return;
        }
        if (amountKopeks <= 0) {
          showToast('Сумма пополнения должна быть больше 0', 'danger');
          return;
        }
        try {
          await apiRequest('/api/admin/billing/adjust', {
            method: 'POST',
            body: {
              clientId: client.id,
              txType: 'topup',
              amountKopeks,
              comment: String(fd.get('comment') ?? '').trim(),
            },
          });
          closeDialog('admin-dialog', dialogToken);
          showToast(`Баланс пополнен на ${formatKopeks(amountKopeks)}`, 'success');
          if (!destroyed) {
            await fetchAll();
          }
        } catch (err) {
          showToast(err instanceof ApiError ? err.message : 'Ошибка пополнения баланса', 'danger');
        }
      },
      'Пополнение…',
    );
  };

  const openPasswordDialog = (client: AdminClientDto) => {
    const dialog = openDialog(
      'admin-dialog',
      `Сброс пароля: ${client.companyName}`,
      `
        <form id="reset-password-form" class="fn-form-stack">
          ${
            client.users.length > 1
              ? `<label class="fn-field">
                  <span>Пользователь</span>
                  <select name="userId">
                    ${client.users
                      .map((u) => `<option value="${u.id}">${escapeHtml(u.email)}</option>`)
                      .join('')}
                  </select>
                </label>`
              : `<input type="hidden" name="userId" value="${client.users[0]?.id ?? ''}" />`
          }
          <label class="fn-field">
            <span>Новый пароль (мин. 8 символов) *</span>
            <input type="password" name="password" required minlength="8" placeholder="Новый пароль" />
          </label>
          <div class="fn-actions-row" style="justify-content:flex-end;margin-top:6px">
            <button type="button" class="outline" data-close-dialog>Отмена</button>
            <button type="submit" class="fn-btn-yellow">Сбросить пароль</button>
          </div>
        </form>
      `,
    );

    const dialogToken = getDialogToken('admin-dialog');
    const form = dialog?.querySelector<HTMLFormElement>('#reset-password-form');
    bindGuardedSubmit(
      form,
      async () => {
        const fd = new FormData(form!);
        const userIdRaw = String(fd.get('userId') ?? '');
        const password = String(fd.get('password') ?? '');
        try {
          await apiRequest(`/api/admin/clients/${client.id}/reset-password`, {
            method: 'POST',
            body: {
              userId: userIdRaw ? Number(userIdRaw) : undefined,
              password,
            },
          });
          closeDialog('admin-dialog', dialogToken);
          showToast('Пароль успешно обновлён', 'success');
        } catch (err) {
          showToast(err instanceof ApiError ? err.message : 'Ошибка сброса пароля', 'danger');
        }
      },
      'Сохранение…',
    );
  };

  const openImpersonateDialog = (client: AdminClientDto) => {
    const primaryUser = client.users.find((u) => u.isActive);
    const dialog = openDialog(
      'admin-dialog',
      `Вход в кабинет клиента: ${client.companyName}`,
      `
        <div class="fn-form-stack">
          <div class="fn-alert" data-variant="warning">
            Вы открываете <strong>полнофункциональный клиентский кабинет</strong> компании «${escapeHtml(client.companyName)}».
            Все действия (отправка одиночных SMS, запуск XLSX-рассылок) выполняются от имени клиента и списывают средства с его баланса.
          </div>
          <div class="fn-field-hint">
            Пользователь: <strong>${escapeHtml(primaryUser ? `${primaryUser.fullName || primaryUser.email} (${primaryUser.email})` : '—')}</strong><br/>
            Доступный баланс: <strong class="tabular">${escapeHtml(formatKopeks(client.availableKopeks))}</strong>
          </div>
          <div class="fn-field-hint">
            Вход фиксируется в журнале аудита. Сессия привязана к вашей текущей админ-сессии, действует до 2 часов и автоматически завершается при выходе из админ-панели.
          </div>
          <div class="fn-actions-row" style="justify-content:flex-end;margin-top:6px">
            <button type="button" class="outline" data-close-dialog>Отмена</button>
            <button type="button" class="fn-btn-yellow" id="confirm-impersonate-btn">Открыть кабинет</button>
          </div>
        </div>
      `,
    );

    const dialogToken = getDialogToken('admin-dialog');
    const confirmBtn = dialog?.querySelector<HTMLButtonElement>('#confirm-impersonate-btn');
    confirmBtn?.addEventListener('click', async () => {
      confirmBtn.disabled = true;
      confirmBtn.textContent = 'Открытие…';

      // Open blank tab synchronously on user click to avoid popup blockers
      const popup = window.open('about:blank', '_blank');
      if (popup) {
        try {
          popup.opener = null;
        } catch {
          // Ignore cross-browser restrictions
        }
      }

      try {
        const res = await apiRequest<AdminImpersonateResponse>(
          `/api/admin/clients/${client.id}/impersonate`,
          { method: 'POST' },
        );
        if (destroyed || !isDialogTokenCurrent('admin-dialog', dialogToken)) {
          if (popup && !popup.closed) {
            popup.close();
          }
          return;
        }
        closeDialog('admin-dialog', dialogToken);
        showToast(`Открыт кабинет клиента «${res.companyName}»`, 'success');
        if (popup && !popup.closed) {
          popup.location.href = res.redirectUrl || '/';
        } else {
          window.location.href = res.redirectUrl || '/';
        }
      } catch (err) {
        if (popup && !popup.closed) {
          popup.close();
        }
        if (confirmBtn.isConnected) {
          confirmBtn.disabled = false;
          confirmBtn.textContent = 'Открыть кабинет';
        }
        showToast(
          err instanceof ApiError ? err.message : 'Не удалось открыть клиентский кабинет',
          'danger',
        );
      }
    });
  };

  const openDeleteDialog = async (client: AdminClientDto) => {
    const seq = ++deleteDialogSeq;
    deleteSummaryAbort?.abort();
    const controller = new AbortController();
    deleteSummaryAbort = controller;

    const title = `Удаление клиента: ${client.companyName}`;
    openDialog(
      'admin-dialog',
      title,
      `<div class="fn-loading-state">Подсчёт связанных данных клиента…</div>`,
    );
    const loadingToken = getDialogToken('admin-dialog');

    let summary: AdminClientDeleteSummaryDto;
    try {
      summary = await apiRequest<AdminClientDeleteSummaryDto>(
        `/api/admin/clients/${client.id}/delete-summary`,
        { signal: controller.signal },
      );
    } catch (err) {
      if (
        destroyed ||
        seq !== deleteDialogSeq ||
        controller.signal.aborted ||
        !isDialogTokenCurrent('admin-dialog', loadingToken)
      ) {
        return;
      }
      const msg = err instanceof ApiError ? err.message : 'Не удалось получить сводку по клиенту';
      openDialog(
        'admin-dialog',
        title,
        `
          <div class="fn-form-stack">
            <div class="fn-alert" data-variant="danger">${escapeHtml(msg)}</div>
            <div class="fn-actions-row" style="justify-content:flex-end">
              <button type="button" class="outline" data-close-dialog>Закрыть</button>
            </div>
          </div>
        `,
      );
      showToast(msg, 'danger');
      return;
    } finally {
      if (deleteSummaryAbort === controller) {
        deleteSummaryAbort = null;
      }
    }

    if (destroyed || seq !== deleteDialogSeq || !isDialogTokenCurrent('admin-dialog', loadingToken)) return;

    const assignedNumsText =
      summary.assignedNumbers.length > 0
        ? summary.assignedNumbers.map((n) => formatPhoneDisplay(n)).join(', ')
        : 'нет';

    const balanceWarning =
      summary.balanceKopeks !== 0 || summary.heldKopeks > 0
        ? `
          <div class="fn-alert" data-variant="warning">
            У клиента ненулевой баланс: <strong class="tabular">${escapeHtml(formatKopeks(summary.balanceKopeks))}</strong>${
              summary.heldKopeks > 0
                ? ` (в резерве: <strong class="tabular">${escapeHtml(formatKopeks(summary.heldKopeks))}</strong>)`
                : ''
            }. Все остатки и резервы будут безвозвратно удалены вместе с историей биллинга.
          </div>
        `
        : '';

    const expectedName = summary.companyName.trim();

    const dialog = openDialog(
      'admin-dialog',
      title,
      `
        <form id="delete-client-form" class="fn-form-stack">
          <div class="fn-alert" data-variant="danger">
            <strong>Необратимое удаление!</strong> Клиент «${escapeHtml(summary.companyName)}» и <strong>все связанные с ним данные</strong> будут полностью удалены без возможности восстановления.
          </div>

          ${balanceWarning}

          <div style="border:1px solid var(--fn-border);border-radius:8px;padding:10px 12px;background:#fafafa;font-size:13px">
            <div style="font-weight:600;margin-bottom:6px">Будет полностью удалено:</div>
            <ul style="margin:0;padding-left:18px;display:flex;flex-direction:column;gap:4px">
              <li>Исходящие SMS: <strong class="tabular">${summary.outgoingMessagesCount}</strong> · Входящие SMS: <strong class="tabular">${summary.incomingMessagesCount}</strong> · Рассылки: <strong class="tabular">${summary.campaignsCount}</strong></li>
              <li>Биллинговые операции (Ledger): <strong class="tabular">${summary.balanceTransactionsCount}</strong></li>
              <li>Журнал событий SMS и связанные логи: <strong class="tabular">${summary.procedureEventsCount}</strong></li>
              <li>Пользователи кабинета: <strong class="tabular">${summary.usersCount}</strong> (активные сессии: <strong class="tabular">${summary.activeSessionsCount}</strong> — будут немедленно завершены)</li>
              <li>Привязки номеров (<span class="tabular">${escapeHtml(assignedNumsText)}</span>) — номера вернутся в пул свободных</li>
            </ul>
          </div>

          <label class="fn-field">
            <span>Для подтверждения введите название компании: <strong>${escapeHtml(expectedName)}</strong></span>
            <input type="text" id="delete-client-confirm-input" autocomplete="off" placeholder="${escapeHtml(expectedName)}" />
          </label>

          <div class="fn-actions-row" style="justify-content:flex-end;margin-top:6px">
            <button type="button" class="outline" data-close-dialog>Отмена</button>
            <button type="submit" class="fn-btn-danger" id="confirm-delete-client-btn" disabled>Удалить навсегда</button>
          </div>
        </form>
      `,
    );

    const deleteFormToken = getDialogToken('admin-dialog');
    const form = dialog?.querySelector<HTMLFormElement>('#delete-client-form');
    const confirmInput = dialog?.querySelector<HTMLInputElement>('#delete-client-confirm-input');
    const confirmBtn = dialog?.querySelector<HTMLButtonElement>('#confirm-delete-client-btn');

    confirmInput?.addEventListener('input', () => {
      if (confirmBtn) {
        confirmBtn.disabled = confirmInput.value.trim() !== expectedName;
      }
    });

    let deleting = false;
    form?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (deleting || !confirmInput || confirmInput.value.trim() !== expectedName) {
        return;
      }
      deleting = true;
      if (confirmBtn) {
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Удаление…';
      }
      try {
        const res = await apiRequest<AdminDeleteClientResponse>(
          `/api/admin/clients/${client.id}`,
          { method: 'DELETE' },
        );
        closeDialog('admin-dialog', deleteFormToken);
        showToast(
          `Клиент «${res.companyName}» полностью удалён (SMS: ${res.deleted.outgoingMessages + res.deleted.incomingMessages}, операций: ${res.deleted.balanceTransactions})`,
          'success',
        );
        if (!destroyed) {
          lastClientsSig = '';
          await fetchAll().catch(() => {});
          poller.reschedule();
        }
      } catch (err) {
        deleting = false;
        if (confirmBtn && confirmBtn.isConnected) {
          confirmBtn.disabled = confirmInput.value.trim() !== expectedName;
          confirmBtn.textContent = 'Удалить навсегда';
        }
        showToast(err instanceof ApiError ? err.message : 'Ошибка удаления клиента', 'danger');
      }
    });
  };

  const poller = createAutoRefresh({
    task: (isBackground) => fetchClientsOnly(isBackground),
    fastIntervalMs: 5_000,
    idleIntervalMs: 15_000,
    isHot: () => clients.some((c) => c.heldKopeks > 0),
    isActive: () => !dialogEl?.open,
  });

  const onDialogClose = () => {
    numbersDialogSeq += 1;
    numbersDialogAbort?.abort();
    numbersDialogAbort = null;
    deleteDialogSeq += 1;
    deleteSummaryAbort?.abort();
    deleteSummaryAbort = null;
    poller.reschedule();
  };
  dialogEl?.addEventListener('close', onDialogClose);

  refreshBtn.addEventListener('click', () => {
    void fetchAll().then(() => poller.reschedule());
  });
  createBtn.addEventListener('click', openCreateDialog);

  void fetchAll().then(() => poller.start(false));

  return () => {
    destroyed = true;
    clientsReqSeq += 1;
    fetchAllSeq += 1;
    numbersDialogSeq += 1;
    numbersDialogAbort?.abort();
    numbersDialogAbort = null;
    deleteDialogSeq += 1;
    deleteSummaryAbort?.abort();
    deleteSummaryAbort = null;
    poller.stop();
    clientsTable.destroy();
    dialogEl?.removeEventListener('close', onDialogClose);
  };
}
