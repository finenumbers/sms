import { describe, expect, it } from 'vitest';
import {
  analyzeBulkPhoneColumn,
  formatPhoneDisplay,
  isRussianDefPhone,
  normalizePhone,
  validateRussianDefRecipient,
} from '../src/phone.js';

describe('normalizePhone', () => {
  it('normalizes Russian phone formats to 7XXXXXXXXXX', () => {
    expect(normalizePhone('+7 (999) 111-22-33')).toEqual({
      valid: true,
      normalized: '79991112233',
      direction: 'ru',
    });

    expect(normalizePhone('89991112233')).toEqual({
      valid: true,
      normalized: '79991112233',
      direction: 'ru',
    });

    expect(normalizePhone('8 (999) 111-22-33')).toEqual({
      valid: true,
      normalized: '79991112233',
      direction: 'ru',
    });

    expect(normalizePhone('79991112233')).toEqual({
      valid: true,
      normalized: '79991112233',
      direction: 'ru',
    });

    expect(normalizePhone('9991112233')).toEqual({
      valid: true,
      normalized: '79991112233',
      direction: 'ru',
    });

    expect(normalizePhone(' (999) 111 22 33 ')).toEqual({
      valid: true,
      normalized: '79991112233',
      direction: 'ru',
    });
  });

  it('normalizes valid international E.164 numbers (10-15 digits not starting with 7)', () => {
    expect(normalizePhone('+375 (29) 123-45-67')).toEqual({
      valid: true,
      normalized: '375291234567',
      direction: 'intl',
    });

    expect(normalizePhone('+1 (202) 555-0123')).toEqual({
      valid: true,
      normalized: '12025550123',
      direction: 'intl',
    });

    expect(normalizePhone('442079460958')).toEqual({
      valid: true,
      normalized: '442079460958',
      direction: 'intl',
    });

    expect(normalizePhone('+81 3-1234-5678')).toEqual({
      valid: true,
      normalized: '81312345678',
      direction: 'intl',
    });

    expect(normalizePhone('+123456789012345')).toEqual({
      valid: true,
      normalized: '123456789012345',
      direction: 'intl',
    });
  });

  it('rejects invalid phone numbers with descriptive errors', () => {
    expect(normalizePhone('').valid).toBe(false);
    expect(normalizePhone('   ').valid).toBe(false);
    expect(normalizePhone('abc12345678').valid).toBe(false);
    expect(normalizePhone('799911122').valid).toBe(false); // too short for RU
    expect(normalizePhone('+799911122334').valid).toBe(false); // too long for RU
    expect(normalizePhone('0123456789').valid).toBe(false); // starts with 0
    expect(normalizePhone('123456789').valid).toBe(false); // < 10 digits
    expect(normalizePhone('+1234567890123456').valid).toBe(false); // > 15 digits
    expect(normalizePhone('7+9991112233').valid).toBe(false); // misplaced +
    expect(normalizePhone('++79991112233').valid).toBe(false); // double +
  });

  it('formats normalized phones for display', () => {
    expect(formatPhoneDisplay('79991112233')).toBe('+7 (999) 111-22-33');
    expect(formatPhoneDisplay('+79991112233')).toBe('+7 (999) 111-22-33');
    expect(formatPhoneDisplay('89991112233')).toBe('+7 (999) 111-22-33');
    expect(formatPhoneDisplay('9991112233')).toBe('+7 (999) 111-22-33');
    expect(formatPhoneDisplay('375291234567')).toBe('+375291234567');
    expect(formatPhoneDisplay('+81 3-1234-5678')).toBe('+81312345678');
    expect(formatPhoneDisplay('900')).toBe('900');
    expect(formatPhoneDisplay('Sberbank')).toBe('Sberbank');
    expect(formatPhoneDisplay('Alfa123')).toBe('Alfa123');
    expect(formatPhoneDisplay('')).toBe('');
  });

  it('strips invisible bidi and zero-width characters copied from messengers', () => {
    expect(normalizePhone('\u202A+7 (999) 111-22-33\u202C')).toEqual({
      valid: true,
      normalized: '79991112233',
      direction: 'ru',
    });
    expect(normalizePhone('\uFEFF\u200E8 (916) 222-33-44\u200B')).toEqual({
      valid: true,
      normalized: '79162223344',
      direction: 'ru',
    });
    expect(formatPhoneDisplay('\u200E+79991112233\u200F')).toBe('+7 (999) 111-22-33');
  });
});

describe('Russian DEF validation & bulk phone column analysis', () => {
  it('checks isRussianDefPhone strictly for 79XXXXXXXXX', () => {
    expect(isRussianDefPhone('79991112233')).toBe(true);
    expect(isRussianDefPhone('79000000000')).toBe(true);
    expect(isRussianDefPhone('74951112233')).toBe(false); // ABC Moscow
    expect(isRussianDefPhone('78121112233')).toBe(false); // ABC SPb
    expect(isRussianDefPhone('78005553535')).toBe(false); // toll-free 800
    expect(isRussianDefPhone('77011112233')).toBe(false); // Kazakhstan +7 7XX
    expect(isRussianDefPhone('375291234567')).toBe(false); // international
    expect(isRussianDefPhone('7999111223')).toBe(false); // 10 digits
  });

  it('validateRussianDefRecipient accepts valid DEF formats and rejects ABC, intl, and invalid phones', () => {
    expect(validateRussianDefRecipient('+7 (999) 111-22-33')).toEqual({
      valid: true,
      normalized: '79991112233',
      direction: 'ru',
    });
    expect(validateRussianDefRecipient('8 (916) 111–22–33')).toEqual({
      valid: true,
      normalized: '79161112233',
      direction: 'ru',
    });
    expect(validateRussianDefRecipient('9991112233')).toEqual({
      valid: true,
      normalized: '79991112233',
      direction: 'ru',
    });

    const abc = validateRussianDefRecipient('+7 (495) 123-45-67');
    expect(abc.valid).toBe(false);
    expect(abc.rejectReason).toBe('not_def');
    expect(abc.error).toContain('495');

    const tollFree = validateRussianDefRecipient('8 (800) 555-35-35');
    expect(tollFree.valid).toBe(false);
    expect(tollFree.rejectReason).toBe('not_def');

    const kz = validateRussianDefRecipient('+7 (701) 123-45-67');
    expect(kz.valid).toBe(false);
    expect(kz.rejectReason).toBe('not_def');

    const intl = validateRussianDefRecipient('+375 (29) 123-45-67');
    expect(intl.valid).toBe(false);
    expect(intl.rejectReason).toBe('not_russian');

    const bad = validateRussianDefRecipient('12345');
    expect(bad.valid).toBe(false);
    expect(bad.rejectReason).toBe('invalid_format');
  });

  it('analyzeBulkPhoneColumn deduplicates normalized DEF numbers and reports blocking issues', () => {
    const clean = analyzeBulkPhoneColumn(
      [
        { phone: '+7 (999) 111-22-33', name: 'Анна' },
        { phone: '89991112233', name: 'Анна дубль 1' },
        { phone: '9991112233', name: 'Анна дубль 2' },
        { phone: '79162223344', name: 'Борис' },
      ],
      'phone',
    );
    expect(clean.hasBlockingIssues).toBe(false);
    expect(clean.blockingSummary).toBeNull();
    expect(clean.totalRows).toBe(4);
    expect(clean.uniqueValidRows.map((r) => r.normalizedPhone)).toEqual([
      '79991112233',
      '79162223344',
    ]);
    expect(clean.duplicates).toHaveLength(2);
    expect(clean.duplicates[0]).toMatchObject({
      rowNum: 3,
      firstRowNum: 2,
      normalized: '79991112233',
    });
    expect(clean.duplicates[1]).toMatchObject({
      rowNum: 4,
      firstRowNum: 2,
      normalized: '79991112233',
    });

    const blocked = analyzeBulkPhoneColumn(
      [
        { phone: '+7 (999) 111-22-33' },
        { phone: '+7 (495) 123-45-67' },
        { phone: '+375 (29) 123-45-67' },
        { phone: '12345' },
      ],
      'phone',
    );
    expect(blocked.hasBlockingIssues).toBe(true);
    expect(blocked.notDefCount).toBe(1);
    expect(blocked.notRussianCount).toBe(1);
    expect(blocked.invalidFormatCount).toBe(1);
    expect(blocked.issues).toHaveLength(3);
    expect(blocked.blockingSummary).toContain('DEF');
  });

  it('analyzeBulkPhoneColumn preserves exact Excel rowNumbers when empty rows were skipped', () => {
    const res = analyzeBulkPhoneColumn(
      [
        { phone: '+7 (999) 111-22-33' },
        { phone: '89991112233' },
        { phone: '+7 (495) 123-45-67' },
      ],
      'phone',
      [2, 7, 15],
    );
    expect(res.uniqueValidRows[0].rowNum).toBe(2);
    expect(res.duplicates[0]).toMatchObject({ rowNum: 7, firstRowNum: 2 });
    expect(res.issues[0]).toMatchObject({ rowNum: 15, reason: 'not_def' });
  });
});
