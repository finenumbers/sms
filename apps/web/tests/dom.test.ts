import { describe, expect, it } from 'vitest';
import {
  escapeHtml,
  formatDateTime,
  formatSignedKopeks,
  localDateInputToIsoBound,
  renderBillingBadge,
  renderCarrierCell,
  renderDateTimeCell,
  renderStatusBadge,
  txTypeLabel,
} from '../src/lib/dom';

describe('web dom utilities', () => {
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
});
