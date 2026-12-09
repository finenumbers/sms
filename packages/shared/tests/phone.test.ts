import { describe, expect, it } from 'vitest';
import { formatPhoneDisplay, normalizePhone } from '../src/phone.js';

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
    expect(formatPhoneDisplay('900')).toBe('900');
    expect(formatPhoneDisplay('Sberbank')).toBe('Sberbank');
    expect(formatPhoneDisplay('Alfa123')).toBe('Alfa123');
    expect(formatPhoneDisplay('')).toBe('');
  });
});
