import { formatPhoneDisplay, type AdminNumberDto } from '@finenumbers/shared';
import { apiRequest, ApiError } from '../lib/api';
import { createAutoRefresh } from '../lib/auto-refresh';
import { escapeHtml, formatDateTime, showToast } from '../lib/dom';
import { createClientChunkedTable } from '../lib/infinite-list';
import type { AdminAppContext } from './main';

export function mountAdminNumbers(container: HTMLElement, _ctx: AdminAppContext): () => void {
  let numbers: AdminNumberDto[] = [];
  let lastNumbersSig = '';
  let requestSeq = 0;
  let destroyed = false;

  container.innerHTML = `
    <div class="fn-page-header">
      <div>
        <h1 class="fn-page-title">Номера Runexis (только чтение)</h1>
        <p class="fn-page-subtitle">Показаны только номера из Runexis DIDAPI с возможностью отправки исходящих SMS (dom_out / int_out). Покупка и бронирование номеров отключены.</p>
      </div>
      <div class="fn-actions-row">
        <button type="button" class="fn-btn-yellow" id="numbers-sync-btn">Синхронизировать с API</button>
      </div>
    </div>

    <article class="card">
      <div class="fn-filter-bar">
        <label class="fn-field">
          <span>Фильтр</span>
          <select id="num-filter">
            <option value="all">Все доступные для SMS</option>
            <option value="free">Свободные</option>
            <option value="assigned">Назначенные клиентам</option>
          </select>
        </label>
        <label class="fn-field fn-field--search">
          <span>Поиск по номеру или клиенту</span>
          <input type="search" id="num-search" placeholder="+7 (939)… или название компании" />
        </label>
        <button type="button" class="outline fn-btn-sm" id="num-refresh-btn">Обновить список</button>
      </div>

      <div class="fn-table-wrap" id="admin-numbers-wrap">
        <table class="fn-table fn-table--fit">
          <thead>
            <tr>
              <th>Номер</th>
              <th>Оператор</th>
              <th>Регион</th>
              <th>Статус Runexis</th>
              <th>SMS-опции (in / dom / int / mass)</th>
              <th>Назначен клиенту</th>
              <th class="fn-col-stretch">Синхронизирован</th>
            </tr>
          </thead>
          <tbody id="admin-numbers-tbody">
            <tr><td colspan="7" class="fn-loading-state">Загрузка номеров…</td></tr>
          </tbody>
        </table>
      </div>
    </article>
  `;

  const syncBtn = container.querySelector<HTMLButtonElement>('#numbers-sync-btn')!;
  const filterSelect = container.querySelector<HTMLSelectElement>('#num-filter')!;
  const searchInput = container.querySelector<HTMLInputElement>('#num-search')!;
  const refreshBtn = container.querySelector<HTMLButtonElement>('#num-refresh-btn')!;
  const tableWrap = container.querySelector<HTMLElement>('#admin-numbers-wrap')!;
  const tbody = container.querySelector<HTMLElement>('#admin-numbers-tbody')!;

  const flag = (label: string, on: boolean) =>
    `<span class="${on ? 'fn-flag-on' : 'fn-flag-off'}">${label}:${on ? '✓' : '✗'}</span>`;

  const numbersTable = createClientChunkedTable<AdminNumberDto>({
    tbody,
    tableWrap,
    colSpan: 7,
    chunkSize: 50,
    emptyText: 'Номера с поддержкой отправки SMS не найдены. Нажмите «Синхронизировать с API».',
    renderRow: (n) => `
      <tr>
        <td class="tabular" style="font-weight:600;white-space:nowrap">${escapeHtml(formatPhoneDisplay(n.phoneNumber))}</td>
        <td style="font-weight:700">${escapeHtml(n.operator || '—')}</td>
        <td>${escapeHtml(n.garTerritory || n.cityName || n.regionName || '—')}</td>
        <td>
          <span class="fn-status" data-variant="${!n.blockStatus || n.blockStatus === 'active' ? 'success' : 'neutral'}">
            ${escapeHtml(n.blockStatus || 'active')}
          </span>
        </td>
        <td style="font-size:12px">
          <div style="display:flex;gap:8px;white-space:nowrap">
            ${flag('in', n.smsIn)}
            ${flag('dom_out', n.smsDomOut)}
            ${flag('int_out', n.smsIntOut)}
            ${flag('in_mass', n.smsInMass)}
          </div>
        </td>
        <td>
          ${
            n.assignedClientName
              ? `<span class="fn-status" data-variant="success">${escapeHtml(n.assignedClientName)}</span>`
              : `<span class="fn-field-hint">Свободен</span>`
          }
        </td>
        <td class="tabular fn-col-stretch" style="white-space:nowrap">${escapeHtml(formatDateTime(n.lastSyncedAt))}</td>
      </tr>
    `,
  });

  const renderTable = (preserveRenderedCount = false) => {
    const f = filterSelect.value;
    const q = searchInput.value.trim().toLowerCase();

    const filtered = numbers.filter((n) => {
      if (f === 'free' && n.assignedClientId !== null) return false;
      if (f === 'assigned' && n.assignedClientId === null) return false;
      if (q) {
        const qDigits = q.replace(/\D/g, '');
        const formatted = formatPhoneDisplay(n.phoneNumber);
        const hay = `${n.phoneNumber} ${formatted} ${n.assignedClientName ?? ''} ${n.operator ?? ''} ${n.garTerritory ?? ''} ${n.regionName ?? ''} ${n.cityName ?? ''}`.toLowerCase();
        if (!hay.includes(q) && !(qDigits.length >= 2 && n.phoneNumber.includes(qDigits))) return false;
      }
      return true;
    });

    numbersTable.setItems(filtered, { preserveRenderedCount });
  };

  const fetchNumbers = async (isBackground = false) => {
    if (destroyed) return;
    const seq = ++requestSeq;
    try {
      const res = await apiRequest<AdminNumberDto[] | { items: AdminNumberDto[] }>(
        '/api/admin/numbers',
      );
      if (destroyed || seq !== requestSeq) return;
      const nextNumbers = Array.isArray(res) ? res : res.items ?? [];
      const nextSig = JSON.stringify(
        nextNumbers.map((n) => [
          n.phoneNumber,
          n.operator,
          n.garTerritory,
          n.regionName,
          n.cityName,
          n.blockStatus,
          n.smsIn,
          n.smsDomOut,
          n.smsIntOut,
          n.smsInMass,
          n.assignedClientId,
          n.assignedClientName,
          n.lastSyncedAt,
        ]),
      );
      numbers = nextNumbers;
      if (nextSig === lastNumbersSig && lastNumbersSig !== '') {
        return;
      }
      const hadPrev = lastNumbersSig !== '';
      lastNumbersSig = nextSig;
      renderTable(isBackground && hadPrev);
    } catch (err) {
      if (destroyed || seq !== requestSeq) return;
      if (!isBackground && lastNumbersSig === '') {
        tbody.innerHTML = `<tr><td colspan="7" class="fn-empty-state">Не удалось загрузить номера</td></tr>`;
      }
      console.error(err);
      if (isBackground) throw err;
    }
  };

  syncBtn.addEventListener('click', async () => {
    syncBtn.disabled = true;
    syncBtn.textContent = 'Синхронизация…';
    try {
      const res = await apiRequest<{
        smsEnabledCount?: number;
        syncedCount?: number;
        synced?: number;
        count?: number;
        totalScanned?: number;
      }>('/api/admin/numbers/sync', {
        method: 'POST',
      });
      const count = res.smsEnabledCount ?? res.syncedCount ?? res.synced ?? res.count ?? 0;
      showToast(`Синхронизировано SMS-номеров: ${count}`, 'success');
      if (!destroyed) {
        await fetchNumbers(false);
        poller.reschedule();
      }
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : 'Ошибка синхронизации номеров', 'danger');
    } finally {
      if (!destroyed && syncBtn.isConnected) {
        syncBtn.disabled = false;
        syncBtn.textContent = 'Синхронизировать с API';
      }
    }
  });

  const poller = createAutoRefresh({
    task: (isBackground) => fetchNumbers(isBackground),
    fastIntervalMs: 30_000,
    idleIntervalMs: 30_000,
  });

  filterSelect.addEventListener('change', () => renderTable(false));
  searchInput.addEventListener('input', () => renderTable(false));
  refreshBtn.addEventListener('click', () => {
    void fetchNumbers(false).then(() => poller.reschedule());
  });

  void fetchNumbers(false).then(() => poller.start(false));

  return () => {
    destroyed = true;
    requestSeq += 1;
    poller.stop();
    numbersTable.destroy();
  };
}
