import { formatKopeks, rubToKopeks, type AdminTariffDto } from '@finenumbers/shared';
import { apiRequest, ApiError } from '../lib/api';
import {
  bindGuardedSubmit,
  closeDialog,
  escapeHtml,
  formatDateTime,
  getDialogToken,
  openDialog,
  showToast,
} from '../lib/dom';
import type { AdminAppContext } from './main';

export function mountAdminTariffs(container: HTMLElement, _ctx: AdminAppContext): () => void {
  let tariffs: AdminTariffDto[] = [];
  let destroyed = false;
  let reqSeq = 0;

  container.innerHTML = `
    <div class="fn-page-header">
      <div>
        <h1 class="fn-page-title">Тарифы</h1>
        <p class="fn-page-subtitle">Управление стоимостью 1 сегмента SMS (PDU) по РФ и международным направлениям</p>
      </div>
      <div class="fn-actions-row">
        <button type="button" class="outline fn-btn-sm" id="tariffs-refresh">Обновить</button>
        <button type="button" class="fn-btn-yellow" id="tariffs-create-btn">+ Создать тариф</button>
      </div>
    </div>

    <article class="card">
      <div class="fn-table-wrap">
        <table class="fn-table fn-table--fit">
          <thead>
            <tr>
              <th>Название</th>
              <th>Цена РФ (1 PDU)</th>
              <th>Международные</th>
              <th>Статус</th>
              <th>Обновлён</th>
              <th class="fn-col-stretch">Действия</th>
            </tr>
          </thead>
          <tbody id="admin-tariffs-tbody">
            <tr><td colspan="6" class="fn-loading-state">Загрузка тарифов…</td></tr>
          </tbody>
        </table>
      </div>
    </article>
  `;

  const tbody = container.querySelector<HTMLElement>('#admin-tariffs-tbody')!;
  const refreshBtn = container.querySelector<HTMLButtonElement>('#tariffs-refresh')!;
  const createBtn = container.querySelector<HTMLButtonElement>('#tariffs-create-btn')!;

  const fetchTariffs = async () => {
    if (destroyed) return;
    const seq = ++reqSeq;
    try {
      const res = await apiRequest<AdminTariffDto[] | { items: AdminTariffDto[] }>('/api/admin/tariffs');
      if (destroyed || seq !== reqSeq) return;
      tariffs = Array.isArray(res) ? res : res.items ?? [];
      renderTable();
    } catch (err) {
      if (destroyed || seq !== reqSeq) return;
      tbody.innerHTML = `<tr><td colspan="6" class="fn-empty-state">Не удалось загрузить тарифы</td></tr>`;
      console.error(err);
    }
  };

  const renderTable = () => {
    if (tariffs.length === 0) {
      tbody.innerHTML = `<tr><td colspan="6" class="fn-empty-state">Тарифов пока нет</td></tr>`;
      return;
    }

    tbody.innerHTML = tariffs
      .map(
        (t) => `
          <tr>
            <td style="font-weight:600">${escapeHtml(t.name)}</td>
            <td class="tabular" style="font-weight:600">${escapeHtml(formatKopeks(t.priceRuKopeks))}</td>
            <td class="tabular">
              ${
                t.allowIntl && t.priceIntlKopeks != null
                  ? `Вкл. (${escapeHtml(formatKopeks(t.priceIntlKopeks))})`
                  : `<span class="fn-field-hint">Отключены</span>`
              }
            </td>
            <td>
              ${
                t.isActive
                  ? `<span class="fn-status" data-variant="success">Активен</span>`
                  : `<span class="fn-status" data-variant="neutral">Архив</span>`
              }
            </td>
            <td class="tabular" style="white-space:nowrap">${escapeHtml(formatDateTime(t.updatedAt))}</td>
            <td class="fn-col-stretch">
              <button type="button" class="outline fn-btn-sm" data-edit-tariff="${t.id}">Редактировать</button>
            </td>
          </tr>
        `,
      )
      .join('');

    tbody.querySelectorAll<HTMLButtonElement>('[data-edit-tariff]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const found = tariffs.find((t) => t.id === Number(btn.dataset.editTariff));
        if (found) openTariffModal(found);
      });
    });
  };

  const openTariffModal = (existing?: AdminTariffDto) => {
    const isEdit = Boolean(existing);
    const ruDefault = existing ? (existing.priceRuKopeks / 100).toFixed(2) : '3.50';
    const intlDefault =
      existing && existing.priceIntlKopeks != null ? (existing.priceIntlKopeks / 100).toFixed(2) : '';

    const dialog = openDialog(
      'admin-dialog',
      isEdit ? `Редактировать тариф: ${existing!.name}` : 'Новый тариф',
      `
        <form id="tariff-form" class="fn-form-stack">
          <label class="fn-field">
            <span>Название тарифа *</span>
            <input type="text" name="name" value="${escapeHtml(existing?.name ?? '')}" required placeholder="Базовый" />
          </label>
          <label class="fn-field">
            <span>Цена за 1 PDU по РФ (₽) *</span>
            <input type="text" name="priceRuRub" value="${escapeHtml(ruDefault)}" required placeholder="3.50" />
          </label>
          <label class="fn-checkbox-label">
            <input type="checkbox" name="allowIntl" id="tariff-allow-intl" ${existing?.allowIntl ? 'checked' : ''} />
            <span>Разрешить международные SMS</span>
          </label>
          <label class="fn-field">
            <span>Цена за 1 PDU международные (₽)</span>
            <input type="text" name="priceIntlRub" id="tariff-price-intl" value="${escapeHtml(intlDefault)}" placeholder="12.00" ${existing?.allowIntl ? 'required' : ''} />
          </label>
          <label class="fn-checkbox-label">
            <input type="checkbox" name="isActive" ${existing ? (existing.isActive ? 'checked' : '') : 'checked'} />
            <span>Тариф активен</span>
          </label>
          <div class="fn-actions-row" style="justify-content:flex-end;margin-top:6px">
            <button type="button" class="outline" data-close-dialog>Отмена</button>
            <button type="submit" class="fn-btn-yellow">${isEdit ? 'Сохранить' : 'Создать'}</button>
          </div>
        </form>
      `,
    );

    const dialogToken = getDialogToken('admin-dialog');
    const form = dialog?.querySelector<HTMLFormElement>('#tariff-form');
    const allowIntlCheckbox = dialog?.querySelector<HTMLInputElement>('#tariff-allow-intl');
    const priceIntlInput = dialog?.querySelector<HTMLInputElement>('#tariff-price-intl');
    allowIntlCheckbox?.addEventListener('change', () => {
      if (priceIntlInput) {
        priceIntlInput.required = allowIntlCheckbox.checked;
      }
    });

    bindGuardedSubmit(
      form,
      async () => {
        const fd = new FormData(form!);
        const allowIntl = fd.get('allowIntl') === 'on';
        let priceRuKopeks = 0;
        let priceIntlKopeks: number | null = null;
        try {
          priceRuKopeks = rubToKopeks(String(fd.get('priceRuRub') ?? '').trim());
          const intlStr = String(fd.get('priceIntlRub') ?? '').trim();
          if (allowIntl) {
            if (!intlStr) {
              showToast('Укажите цену за 1 PDU для международных SMS', 'danger');
              return;
            }
            priceIntlKopeks = rubToKopeks(intlStr);
          } else {
            priceIntlKopeks = null;
          }
        } catch {
          showToast('Некорректный формат цены', 'danger');
          return;
        }

        if (priceRuKopeks < 0 || (priceIntlKopeks !== null && priceIntlKopeks < 0)) {
          showToast('Цена не может быть отрицательной', 'danger');
          return;
        }

        try {
          if (isEdit && existing) {
            await apiRequest(`/api/admin/tariffs/${existing.id}`, {
              method: 'PATCH',
              body: {
                name: String(fd.get('name') ?? '').trim(),
                priceRuKopeks,
                priceIntlKopeks,
                allowIntl,
                isActive: fd.get('isActive') === 'on',
              },
            });
            showToast('Тариф обновлён', 'success');
          } else {
            await apiRequest('/api/admin/tariffs', {
              method: 'POST',
              body: {
                name: String(fd.get('name') ?? '').trim(),
                priceRuKopeks,
                priceIntlKopeks,
                allowIntl,
                isActive: fd.get('isActive') === 'on',
              },
            });
            showToast('Тариф создан', 'success');
          }
          closeDialog('admin-dialog', dialogToken);
          if (!destroyed) {
            await fetchTariffs();
          }
        } catch (err) {
          showToast(err instanceof ApiError ? err.message : 'Ошибка сохранения тарифа', 'danger');
        }
      },
      'Сохранение…',
    );
  };

  refreshBtn.addEventListener('click', () => void fetchTariffs());
  createBtn.addEventListener('click', () => openTariffModal());

  void fetchTariffs();

  return () => {
    destroyed = true;
    reqSeq += 1;
  };
}
