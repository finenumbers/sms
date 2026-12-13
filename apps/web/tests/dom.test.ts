// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bindGuardedClick,
  bindGuardedSubmit,
  closeDialog,
  escapeHtml,
  formatDateTime,
  formatSignedKopeks,
  getDialogToken,
  isDialogTokenCurrent,
  localDateInputToIsoBound,
  openDialog,
  renderBillingBadge,
  renderCarrierCell,
  renderDateTimeCell,
  renderStatusBadge,
  showToast,
  txTypeLabel,
  updateSelectOptionsSafely,
  wireDialogClose,
  wireMobileSidebarToggle,
} from '../src/lib/dom';

describe('web dom utilities', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('escapes HTML special characters against XSS', () => {
    expect(escapeHtml(`<script>alert("x" & 'y')</script>`)).toBe(
      '&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;',
    );
    expect(escapeHtml(null)).toBe('');
    expect(escapeHtml(undefined)).toBe('');
  });

  it('formats dates and renders date/time cells safely', () => {
    expect(formatDateTime(null)).toBe('—');
    expect(formatDateTime('invalid-date')).toBe('—');
    expect(renderDateTimeCell(null)).toContain('—');
    const cell = renderDateTimeCell(new Date(2026, 5, 7, 8, 9, 5));
    expect(cell).toContain('07.06.2026');
    expect(cell).toContain('08:09:05');
  });

  it('converts local YYYY-MM-DD date inputs to local-day UTC ISO boundaries and rejects rollovers', () => {
    const startIso = localDateInputToIsoBound('2026-06-15', false);
    const endIso = localDateInputToIsoBound('2026-06-15', true);
    expect(startIso).toBeDefined();
    expect(endIso).toBeDefined();
    const start = new Date(startIso!);
    const end = new Date(endIso!);
    expect(start.getFullYear()).toBe(2026);
    expect(start.getMonth()).toBe(5);
    expect(start.getDate()).toBe(15);
    expect(start.getHours()).toBe(0);
    expect(start.getMinutes()).toBe(0);
    expect(start.getSeconds()).toBe(0);
    expect(start.getMilliseconds()).toBe(0);
    expect(end.getFullYear()).toBe(2026);
    expect(end.getMonth()).toBe(5);
    expect(end.getDate()).toBe(15);
    expect(end.getHours()).toBe(23);
    expect(end.getMinutes()).toBe(59);
    expect(end.getSeconds()).toBe(59);
    expect(end.getMilliseconds()).toBe(999);
    expect(end.getTime() - start.getTime()).toBe(24 * 60 * 60 * 1000 - 1);

    expect(localDateInputToIsoBound('2026-02-31', false)).toBeUndefined();
    expect(localDateInputToIsoBound('not-a-date', true)).toBeUndefined();
    expect(localDateInputToIsoBound('', false)).toBeUndefined();
  });

  it('renders status, billing, carrier badges and signed kopeks', () => {
    expect(renderStatusBadge('delivered')).toContain('data-variant="success"');
    expect(renderStatusBadge('delivered')).toContain('Доставлено');
    expect(renderStatusBadge('<img onerror=1>')).toContain('&lt;img onerror=1&gt;');

    expect(formatSignedKopeks(350)).toMatch(/^\+3,50/);
    expect(formatSignedKopeks(-350)).toMatch(/^-3,50/);
    expect(formatSignedKopeks(0)).toMatch(/^0,00/);

    expect(renderBillingBadge('captured', 350, 350)).toContain('Списано');
    expect(renderBillingBadge('held', 350, 0)).toContain('В резерве');
    expect(renderBillingBadge('released', 350, 0)).toContain('Возвращено');

    expect(renderCarrierCell(null, null, { loading: true })).toContain('Определение…');
    expect(renderCarrierCell(null, null, { direction: 'intl' })).toContain('Международный');
    expect(renderCarrierCell('ПАО "МТС"', 'г. Москва')).toContain('ПАО &quot;МТС&quot;');

    expect(txTypeLabel('capture')).toBe('Списание');
    expect(txTypeLabel('custom_type')).toBe('custom_type');
  });

  it('updateSelectOptionsSafely preserves valid selection, falls back to index 0 when removed, and defers while focused', () => {
    document.body.innerHTML = `<select id="s"><option value="">Все</option><option value="1">A</option><option value="2">B</option></select>`;
    const select = document.getElementById('s') as HTMLSelectElement;
    select.value = '2';

    // Option 2 still exists -> preserved
    updateSelectOptionsSafely(
      select,
      `<option value="">Все</option><option value="2">B updated</option><option value="3">C</option>`,
    );
    expect(select.value).toBe('2');
    expect(select.selectedIndex).toBe(1);

    // Option 2 removed -> falls back to first option instead of selectedIndex = -1
    updateSelectOptionsSafely(select, `<option value="">Все</option><option value="3">C</option>`);
    expect(select.selectedIndex).toBe(0);
    expect(select.value).toBe('');

    // Deferred while focused until blur
    select.focus();
    expect(document.activeElement).toBe(select);
    updateSelectOptionsSafely(
      select,
      `<option value="">Все</option><option value="4">D</option>`,
    );
    expect(select.options[1].value).toBe('3');
    select.blur();
    expect(select.options[1].value).toBe('4');
  });

  it('openDialog/closeDialog isolates shared dialog mutations with monotonic dialog tokens', () => {
    document.body.innerHTML = `
      <dialog id="admin-dialog">
        <header><h3></h3><button data-close-dialog>×</button></header>
        <div class="fn-dialog-body"></div>
      </dialog>
    `;
    const dialog = wireDialogClose('admin-dialog')!;
    // Polyfill showModal/close if happy-dom does not toggle open cleanly
    if (typeof dialog.showModal !== 'function') {
      dialog.showModal = () => {
        dialog.setAttribute('open', '');
      };
    }

    openDialog('admin-dialog', 'First', '<p>One</p>');
    const firstToken = getDialogToken('admin-dialog');
    expect(firstToken).toBeGreaterThan(0);
    expect(isDialogTokenCurrent('admin-dialog', firstToken)).toBe(true);

    // Second dialog replaces first -> firstToken becomes stale
    openDialog('admin-dialog', 'Second', '<p>Two</p>');
    const secondToken = getDialogToken('admin-dialog');
    expect(secondToken).toBeGreaterThan(firstToken);
    expect(isDialogTokenCurrent('admin-dialog', firstToken)).toBe(false);
    expect(isDialogTokenCurrent('admin-dialog', secondToken)).toBe(true);

    // Late close from first dialog must NOT close second dialog
    expect(closeDialog('admin-dialog', firstToken)).toBe(false);
    expect(dialog.open).toBe(true);

    // Matching token closes dialog
    expect(closeDialog('admin-dialog', secondToken)).toBe(true);
    expect(dialog.open).toBe(false);
  });

  it('showToast renders message, promotes popover top-layer, supports close button and auto-dismiss', () => {
    vi.useFakeTimers();
    document.body.innerHTML = `<div id="fn-toast-region" popover="manual"></div>`;
    const region = document.getElementById('fn-toast-region') as HTMLElement & {
      showPopover?: () => void;
      hidePopover?: () => void;
    };
    let popoverOpen = false;
    const showSpy = vi.fn(() => {
      popoverOpen = true;
    });
    const hideSpy = vi.fn(() => {
      popoverOpen = false;
    });
    region.showPopover = showSpy;
    region.hidePopover = hideSpy;
    const origMatches = region.matches.bind(region);
    region.matches = (sel: string) => (sel === ':popover-open' ? popoverOpen : origMatches(sel));

    showToast('Первое уведомление', 'success', 2000);
    expect(region.querySelectorAll('.fn-toast')).toHaveLength(1);
    expect(region.textContent).toContain('Первое уведомление');
    expect(showSpy).toHaveBeenCalledTimes(1);

    // Second toast re-promotes top layer via hidePopover + showPopover
    showToast('Второе уведомление', 'danger', 2000);
    expect(region.querySelectorAll('.fn-toast')).toHaveLength(2);
    expect(hideSpy).toHaveBeenCalledTimes(1);
    expect(showSpy).toHaveBeenCalledTimes(2);

    // Manual dismiss of first toast keeps popover open while second remains
    const closeButtons = region.querySelectorAll<HTMLButtonElement>('.fn-toast-close');
    closeButtons[0].click();
    expect(region.querySelectorAll('.fn-toast')).toHaveLength(1);
    expect(hideSpy).toHaveBeenCalledTimes(1);

    // Auto-dismiss removes remaining toast and hides popover
    vi.advanceTimersByTime(2300);
    expect(region.querySelectorAll('.fn-toast')).toHaveLength(0);
    expect(hideSpy).toHaveBeenCalledTimes(2);
  });

  it('bindGuardedSubmit and bindGuardedClick prevent concurrent double invocations', async () => {
    document.body.innerHTML = `
      <form id="f"><button type="submit">Save</button></form>
      <button type="button" id="b">Run</button>
    `;
    const form = document.getElementById('f') as HTMLFormElement;
    const submitBtn = form.querySelector('button') as HTMLButtonElement;
    const btn = document.getElementById('b') as HTMLButtonElement;

    let resolveForm!: () => void;
    const formHandler = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveForm = resolve;
        }),
    );
    bindGuardedSubmit(form, formHandler, 'Saving…');

    form.dispatchEvent(new Event('submit', { cancelable: true }));
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    expect(formHandler).toHaveBeenCalledTimes(1);
    expect(submitBtn.disabled).toBe(true);
    expect(submitBtn.textContent).toBe('Saving…');
    resolveForm();
    await Promise.resolve();
    await Promise.resolve();
    expect(submitBtn.disabled).toBe(false);
    expect(submitBtn.textContent).toBe('Save');

    let resolveClick!: () => void;
    const clickHandler = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveClick = resolve;
        }),
    );
    bindGuardedClick(btn, clickHandler, 'Running…');

    btn.click();
    btn.click();
    expect(clickHandler).toHaveBeenCalledTimes(1);
    expect(btn.disabled).toBe(true);
    resolveClick();
    await Promise.resolve();
    await Promise.resolve();
    expect(btn.disabled).toBe(false);
  });

  it('wireMobileSidebarToggle closes mobile sidebar even when clicking the already-active nav link (L7)', () => {
    document.body.innerHTML = `
      <button type="button" data-sidebar-toggle>Menu</button>
      <aside data-sidebar>
        <a href="#clients" data-nav="clients" aria-current="page">Клиенты</a>
      </aside>
    `;
    document.body.classList.remove('fn-sidebar-open');
    wireMobileSidebarToggle();

    const toggle = document.querySelector<HTMLButtonElement>('[data-sidebar-toggle]')!;
    const activeLink = document.querySelector<HTMLAnchorElement>('a[data-nav="clients"]')!;

    toggle.click();
    expect(document.body.classList.contains('fn-sidebar-open')).toBe(true);

    activeLink.click();
    expect(document.body.classList.contains('fn-sidebar-open')).toBe(false);
  });
});
