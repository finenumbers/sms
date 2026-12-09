import { formatKopeks } from '@finenumbers/shared';

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatDateTime(input: string | Date | null | undefined): string {
  if (!input) return '—';
  const d = typeof input === 'string' ? new Date(input) : input;
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} / ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatPhoneDisplay(phone: string | null | undefined): string {
  if (!phone) return '—';
  const digits = phone.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('7')) {
    return `+7 (${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7, 9)}-${digits.slice(9, 11)}`;
  }
  return phone;
}

export function renderStatusBadge(status: string): string {
  const map: Record<string, { label: string; variant: 'success' | 'danger' | 'warning' | 'neutral' }> = {
    queued: { label: 'В очереди', variant: 'warning' },
    sending: { label: 'Отправка', variant: 'warning' },
    sent: { label: 'Отправлено', variant: 'warning' },
    delivered: { label: 'Доставлено', variant: 'success' },
    received: { label: 'Получено', variant: 'success' },
    failed: { label: 'Ошибка', variant: 'danger' },
    expired: { label: 'Истёк срок', variant: 'neutral' },
    processing: { label: 'В процессе', variant: 'warning' },
    completed: { label: 'Завершена', variant: 'success' },
    partial: { label: 'Частично', variant: 'warning' },
    cancelled: { label: 'Отменена', variant: 'neutral' },
  };
  const item = map[status] ?? { label: status, variant: 'neutral' as const };
  return `<span class="fn-status" data-variant="${item.variant}">${escapeHtml(item.label)}</span>`;
}

export function renderBillingBadge(
  billingStatus: string,
  heldKopeks: number,
  chargedKopeks: number,
): string {
  if (billingStatus === 'captured') {
    return `<span class="fn-money-neutral">Списано ${escapeHtml(formatKopeks(chargedKopeks))}</span>`;
  }
  if (billingStatus === 'held') {
    return `<span class="fn-money-muted">В резерве ${escapeHtml(formatKopeks(heldKopeks))}</span>`;
  }
  if (billingStatus === 'released') {
    return `<span class="fn-money-muted">Возвращено 0,00 ₽</span>`;
  }
  return `<span class="fn-money-muted">${escapeHtml(billingStatus)}</span>`;
}

export function txTypeLabel(txType: string): string {
  const map: Record<string, string> = {
    topup: 'Пополнение',
    adjustment: 'Корректировка',
    hold: 'Резервирование',
    hold_adjust: 'Корр. резерва',
    capture: 'Списание',
    release: 'Возврат резерва',
  };
  return map[txType] ?? txType;
}

export function showToast(
  message: string,
  variant: 'success' | 'danger' | 'warning' | 'info' = 'info',
  durationMs = 4200,
): void {
  const region = document.getElementById('fn-toast-region');
  if (!region) return;
  const item = document.createElement('div');
  item.className = 'fn-toast';
  item.dataset.variant = variant;
  item.textContent = message;
  region.appendChild(item);
  window.setTimeout(() => {
    item.style.opacity = '0';
    item.style.transition = 'opacity 0.2s ease';
    window.setTimeout(() => item.remove(), 220);
  }, durationMs);
}

export function wireDialogClose(dialogId: string): HTMLDialogElement | null {
  const dialog = document.getElementById(dialogId) as HTMLDialogElement | null;
  if (!dialog) return null;
  dialog.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('[data-close-dialog]') || target === dialog) {
      dialog.close();
    }
  });
  return dialog;
}

export function openDialog(
  dialogId: string,
  title: string,
  bodyHtml: string,
): HTMLDialogElement | null {
  const dialog = document.getElementById(dialogId) as HTMLDialogElement | null;
  if (!dialog) return null;
  const titleEl = dialog.querySelector('h3');
  const bodyEl = dialog.querySelector('.fn-dialog-body');
  if (titleEl) titleEl.textContent = title;
  if (bodyEl) bodyEl.innerHTML = bodyHtml;
  if (!dialog.open) {
    dialog.showModal();
  }
  return dialog;
}

export function closeDialog(dialogId: string): void {
  const dialog = document.getElementById(dialogId) as HTMLDialogElement | null;
  if (dialog?.open) {
    dialog.close();
  }
}

export function wireMobileSidebarToggle(): void {
  const toggles = document.querySelectorAll('[data-sidebar-toggle]');
  toggles.forEach((btn) => {
    btn.addEventListener('click', () => {
      document.body.classList.toggle('fn-sidebar-open');
    });
  });

  document.addEventListener('click', (e) => {
    if (!document.body.classList.contains('fn-sidebar-open')) return;
    const target = e.target as HTMLElement | null;
    if (!target?.closest('aside[data-sidebar]') && !target?.closest('[data-sidebar-toggle]')) {
      document.body.classList.remove('fn-sidebar-open');
    }
  });
}

export function insertAtCursor(textarea: HTMLTextAreaElement, textToInsert: string): void {
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? textarea.value.length;
  const before = textarea.value.slice(0, start);
  const after = textarea.value.slice(end);
  textarea.value = `${before}${textToInsert}${after}`;
  const nextPos = start + textToInsert.length;
  textarea.focus();
  textarea.setSelectionRange(nextPos, nextPos);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}
