import { describe, expect, it } from 'vitest';
import {
  calculateSmsCostKopeks,
  formatKopeks,
  rubToKopeks,
} from '../src/money.js';

describe('money utilities', () => {
  describe('formatKopeks', () => {
    it('formats kopeks into Russian ruble strings', () => {
      expect(formatKopeks(0)).toBe('0,00 ₽');
      expect(formatKopeks(-0)).toBe('0,00 ₽');
      expect(formatKopeks(5)).toBe('0,05 ₽');
      expect(formatKopeks(50)).toBe('0,50 ₽');
      expect(formatKopeks(350)).toBe('3,50 ₽');
      expect(formatKopeks(94500)).toBe('945,00 ₽');
      expect(formatKopeks(100000)).toBe('1 000,00 ₽');
      expect(formatKopeks(123456789)).toBe('1 234 567,89 ₽');
      expect(formatKopeks(-94500)).toBe('-945,00 ₽');
      expect(formatKopeks(-5)).toBe('-0,05 ₽');
    });

    it('throws on non-finite numbers', () => {
      expect(() => formatKopeks(Number.NaN)).toThrow();
      expect(() => formatKopeks(Number.POSITIVE_INFINITY)).toThrow();
    });
  });

  describe('rubToKopeks', () => {
    it('converts numbers safely without floating-point drift', () => {
      expect(rubToKopeks(0)).toBe(0);
      expect(rubToKopeks(3.5)).toBe(350);
      expect(rubToKopeks(19.99)).toBe(1999);
      expect(rubToKopeks(1.005)).toBe(101);
      expect(rubToKopeks(0.1 + 0.2)).toBe(30);
      expect(rubToKopeks(945)).toBe(94500);
      expect(rubToKopeks(-10.05)).toBe(-1005);
    });

    it('converts Russian and standard string representations', () => {
      expect(rubToKopeks('3,50')).toBe(350);
      expect(rubToKopeks('3.5')).toBe(350);
      expect(rubToKopeks(' 1 000,00 ')).toBe(100000);
      expect(rubToKopeks('19.99')).toBe(1999);
      expect(rubToKopeks('-3,50')).toBe(-350);
      expect(rubToKopeks('1.005')).toBe(101);
      expect(rubToKopeks('1.004')).toBe(100);
    });

    it('throws on invalid values', () => {
      expect(() => rubToKopeks('')).toThrow();
      expect(() => rubToKopeks('abc')).toThrow();
      expect(() => rubToKopeks(Number.NaN)).toThrow();
      expect(() => rubToKopeks(Number.POSITIVE_INFINITY)).toThrow();
    });
  });

  describe('calculateSmsCostKopeks', () => {
    it('multiplies PDU and kopek tariff safely', () => {
      expect(calculateSmsCostKopeks(0, 350)).toBe(0);
      expect(calculateSmsCostKopeks(1, 350)).toBe(350);
      expect(calculateSmsCostKopeks(3, 350)).toBe(1050);
      expect(calculateSmsCostKopeks(10, 0)).toBe(0);
    });

    it('throws on negative or non-finite values', () => {
      expect(() => calculateSmsCostKopeks(-1, 350)).toThrow();
      expect(() => calculateSmsCostKopeks(1, -350)).toThrow();
      expect(() => calculateSmsCostKopeks(Number.NaN, 350)).toThrow();
    });
  });
});
