import { formatKopeks, formatPhoneDisplay } from '@finenumbers/shared';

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

/**
 * Converts a local HTML `<input type="date">` value (`YYYY-MM-DD`) into an exact UTC ISO
 * boundary timestamp representing the start (00:00:00.000) or end (23:59:59.999) of that
 * local calendar day in the user's browser timezone.
 */
export function localDateInputToIsoBound(
  dateStr: string | null | undefined,
  endOfDay: boolean,
): string | undefined {
  const trimmed = (dateStr ?? '').trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = endOfDay
    ? new Date(year, month - 1, day, 23, 59, 59, 999)
    : new Date(year, month - 1, day, 0, 0, 0, 0);
  if (
    Number.isNaN(dt.getTime()) ||
    dt.getFullYear() !== year ||
    dt.getMonth() !== month - 1 ||
    dt.getDate() !== day
  ) {
    return undefined;
  }
  return dt.toISOString();
}

const pendingSelectOptions = new WeakMap<HTMLSelectElement, string>();
const selectBlurWired = new WeakSet<HTMLSelectElement>();

/**
 * Updates `<select>` options without interrupting an open/focused dropdown.
 * If the select is currently focused, defers DOM replacement until `blur`.
 */
export function updateSelectOptionsSafely(
  select: HTMLSelectElement,
  optionsHtml: string,
): void {
  const apply = (html: string) => {
    if (select.dataset.fnLastOptionsHtml === html) return;
    const prevVal = select.value;
    select.innerHTML = html;
    select.dataset.fnLastOptionsHtml = html;
    if (prevVal && Array.from(select.options).some((opt) => opt.value === prevVal)) {
      select.value = prevVal;
    } else if (select.options.length > 0) {
      select.selectedIndex = 0;
    }
  };

  if (document.activeElement === select) {
    pendingSelectOptions.set(select, optionsHtml);
    if (!selectBlurWired.has(select)) {
      selectBlurWired.add(select);
      select.addEventListener('blur', () => {
        const queued = pendingSelectOptions.get(select);
        if (queued !== undefined) {
          pendingSelectOptions.delete(select);
          apply(queued);
        }
      });
    }
    return;
  }

  pendingSelectOptions.delete(select);
  apply(optionsHtml);
}

export function renderDateTimeCell(input: string | Date | null | undefined): string {
  if (!input) return '<span class="fn-field-hint">—</span>';
  const d = typeof input === 'string' ? new Date(input) : input;
  if (Number.isNaN(d.getTime())) return '<span class="fn-field-hint">—</span>';
  const pad = (n: number) => String(n).padStart(2, '0');
  const datePart = `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`;
  const timePart = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return `
    <div class="fn-datetime-cell">
      <div class="fn-datetime-date">${datePart}</div>
      <div class="fn-datetime-time">${timePart}</div>
    </div>
  `;
}

export function renderPrimaryPhoneCell(
  phoneNumber: string,
  direction: 'outgoing' | 'incoming',
): string {
  const formatted = escapeHtml(formatPhoneDisplay(phoneNumber));
  const icon =
    direction === 'outgoing'
      ? `<svg class="fn-phone-dir-icon is-outgoing" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 11.5L11.5 4.5M6 4.5h5.5V10"/></svg>`
      : `<svg class="fn-phone-dir-icon is-incoming" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.5 4.5L4.5 11.5M10 11.5H4.5V6"/></svg>`;
  return `<span class="fn-phone-with-dir">${icon}<span>${formatted}</span></span>`;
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

export function formatSignedKopeks(kopeks: number): string {
  const formatted = formatKopeks(kopeks);
  return kopeks > 0 ? `+${formatted}` : formatted;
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
    return `<span class="fn-money-muted">Возвращено ${escapeHtml(formatKopeks(heldKopeks))}</span>`;
  }
  return `<span class="fn-money-muted">${escapeHtml(billingStatus)}</span>`;
}

export function renderCarrierCell(
  operator: string | null | undefined,
  gar: string | null | undefined,
  options?: { direction?: 'ru' | 'intl' | null; loading?: boolean },
): string {
  if (options?.loading) {
    return `<div class="fn-carrier-cell"><div class="fn-carrier-gar">Определение…</div></div>`;
  }
  if (options?.direction === 'intl') {
    return `
      <div class="fn-carrier-cell">
        <div class="fn-carrier-op">Международный</div>
        <div class="fn-carrier-gar">—</div>
      </div>
    `;
  }
  const opText = operator?.trim() || '';
  const garText = gar?.trim() || '';
  if (!opText && !garText) {
    return `<span class="fn-field-hint">—</span>`;
  }
  const safeOp = escapeHtml(opText || '—');
  const safeGar = escapeHtml(garText || '—');
  return `
    <div class="fn-carrier-cell">
      <div class="fn-carrier-op" title="${safeOp}">${safeOp}</div>
      <div class="fn-carrier-gar" title="${safeGar}">${safeGar}</div>
    </div>
  `;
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

function promoteToastRegionToTopLayer(region: HTMLElement): void {
  if (typeof region.showPopover !== 'function') return;
  if (!region.hasAttribute('popover')) {
    region.setAttribute('popover', 'manual');
  }
  try {
    let isOpen = false;
    try {
      isOpen = region.matches(':popover-open');
    } catch {
      isOpen = false;
    }
    if (isOpen && typeof region.hidePopover === 'function') {
      region.hidePopover();
    }
    region.showPopover();
  } catch {
    // Ignore environments without full Popover API support
  }
}

function hideToastRegionIfEmpty(region: HTMLElement): void {
  if (region.childElementCount > 0) return;
  if (typeof region.hidePopover !== 'function') return;
  try {
    let isOpen = true;
    try {
      isOpen = region.matches(':popover-open');
    } catch {
      isOpen = true;
    }
    if (isOpen) {
      region.hidePopover();
    }
  } catch {
    // Ignore environments without full Popover API support
  }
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

  const textSpan = document.createElement('span');
  textSpan.className = 'fn-toast-text';
  textSpan.textContent = message;

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'fn-toast-close';
  closeBtn.setAttribute('aria-label', 'Закрыть уведомление');
  closeBtn.textContent = '×';

  item.appendChild(textSpan);
  item.appendChild(closeBtn);
  region.appendChild(item);
  promoteToastRegionToTopLayer(region);

  let dismissed = false;
  let paused = false;
  let dismissTimer: number | null = null;
  let removeTimer: number | null = null;

  const removeNow = () => {
    if (dismissed) return;
    dismissed = true;
    if (dismissTimer !== null) {
      window.clearTimeout(dismissTimer);
      dismissTimer = null;
    }
    if (removeTimer !== null) {
      window.clearTimeout(removeTimer);
      removeTimer = null;
    }
    item.remove();
    hideToastRegionIfEmpty(region);
  };

  const fadeAndRemove = () => {
    if (dismissed) return;
    if (paused) return;
    item.style.opacity = '0';
    item.style.transition = 'opacity 0.2s ease';
    removeTimer = window.setTimeout(removeNow, 220);
  };

  const scheduleDismiss = (delay: number) => {
    if (dismissTimer !== null) {
      window.clearTimeout(dismissTimer);
    }
    dismissTimer = window.setTimeout(fadeAndRemove, delay);
  };

  closeBtn.addEventListener('click', removeNow);
  item.addEventListener('pointerenter', () => {
    paused = true;
    if (dismissTimer !== null) {
      window.clearTimeout(dismissTimer);
      dismissTimer = null;
    }
  });
  item.addEventListener('pointerleave', () => {
    paused = false;
    if (!dismissed && !item.contains(document.activeElement)) {
      scheduleDismiss(Math.min(1800, durationMs));
    }
  });
  item.addEventListener('focusin', () => {
    paused = true;
    if (dismissTimer !== null) {
      window.clearTimeout(dismissTimer);
      dismissTimer = null;
    }
  });
  item.addEventListener('focusout', () => {
    if (!item.contains(document.activeElement)) {
      paused = false;
      if (!dismissed) {
        scheduleDismiss(Math.min(1800, durationMs));
      }
    }
  });

  scheduleDismiss(durationMs);
}

let dialogSeqCounter = 0;
const dialogTokens = new WeakMap<HTMLDialogElement, number>();

function bumpDialogToken(dialog: HTMLDialogElement): number {
  const next = ++dialogSeqCounter;
  dialogTokens.set(dialog, next);
  dialog.dataset.fnDialogToken = String(next);
  return next;
}

export function getDialogToken(dialogId: string): number {
  const dialog = document.getElementById(dialogId) as HTMLDialogElement | null;
  if (!dialog) return 0;
  return dialogTokens.get(dialog) ?? 0;
}

export function isDialogTokenCurrent(dialogId: string, expectedToken: number): boolean {
  if (expectedToken <= 0) return false;
  const dialog = document.getElementById(dialogId) as HTMLDialogElement | null;
  if (!dialog || !dialog.open) return false;
  return dialogTokens.get(dialog) === expectedToken;
}

export function wireDialogClose(dialogId: string): HTMLDialogElement | null {
  const dialog = document.getElementById(dialogId) as HTMLDialogElement | null;
  if (!dialog) return null;
  let pointerDownOnBackdrop = false;

  dialog.addEventListener('close', () => {
    bumpDialogToken(dialog);
  });

  dialog.addEventListener('pointerdown', (e) => {
    pointerDownOnBackdrop = e.target === dialog;
  });

  dialog.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('[data-close-dialog]')) {
      pointerDownOnBackdrop = false;
      dialog.close();
      return;
    }
    if (target === dialog && pointerDownOnBackdrop) {
      const sel = window.getSelection?.();
      if (!sel || sel.toString().length === 0) {
        dialog.close();
      }
    }
    pointerDownOnBackdrop = false;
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
  bumpDialogToken(dialog);
  const titleEl = dialog.querySelector('h3');
  const bodyEl = dialog.querySelector('.fn-dialog-body');
  if (titleEl) titleEl.textContent = title;
  if (bodyEl) bodyEl.innerHTML = bodyHtml;
  if (!dialog.open) {
    dialog.showModal();
  }
  return dialog;
}

export function closeDialog(dialogId: string, expectedToken?: number): boolean {
  const dialog = document.getElementById(dialogId) as HTMLDialogElement | null;
  if (!dialog) return false;
  if (expectedToken !== undefined && dialogTokens.get(dialog) !== expectedToken) {
    return false;
  }
  if (dialog.open) {
    dialog.close();
    return true;
  }
  return false;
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
    if (
      target?.closest('aside[data-sidebar] a[data-nav]') ||
      (!target?.closest('aside[data-sidebar]') && !target?.closest('[data-sidebar-toggle]'))
    ) {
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

export function bindGuardedSubmit(
  form: HTMLFormElement | null | undefined,
  handler: (e: SubmitEvent) => Promise<void>,
  busyLabel?: string,
): void {
  if (!form) return;
  let inFlight = false;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (inFlight) return;
    inFlight = true;
    const submitBtn = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    const prevDisabled = submitBtn?.disabled ?? false;
    const prevText = submitBtn?.textContent ?? '';
    if (submitBtn) {
      submitBtn.disabled = true;
      if (busyLabel) submitBtn.textContent = busyLabel;
    }
    try {
      await handler(e);
    } finally {
      inFlight = false;
      if (submitBtn && submitBtn.isConnected) {
        submitBtn.disabled = prevDisabled;
        if (busyLabel) submitBtn.textContent = prevText;
      }
    }
  });
}

export function bindGuardedClick(
  button: HTMLButtonElement | null | undefined,
  handler: (e: MouseEvent) => Promise<void>,
  busyLabel?: string,
): void {
  if (!button) return;
  let inFlight = false;
  button.addEventListener('click', async (e) => {
    if (inFlight || button.disabled) return;
    inFlight = true;
    const prevText = button.textContent ?? '';
    button.disabled = true;
    if (busyLabel) button.textContent = busyLabel;
    try {
      await handler(e);
    } finally {
      inFlight = false;
      if (button.isConnected) {
        button.disabled = false;
        if (busyLabel) button.textContent = prevText;
      }
    }
  });
}
