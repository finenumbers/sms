import { describe, expect, it } from 'vitest';
import { analyzeSmsText, isGsm7Text } from '../src/sms-pdu.js';

describe('analyzeSmsText', () => {
  it('returns 0 PDUs for empty text', () => {
    expect(analyzeSmsText('')).toEqual({
      encoding: 'GSM-7',
      charCount: 0,
      pduCount: 0,
      maxPerSegment: 160,
      remainingInSegment: 160,
    });
  });

  it('handles basic GSM-7 single and multipart boundaries (160 vs 161, 306 vs 307)', () => {
    const at160 = analyzeSmsText('A'.repeat(160));
    expect(at160).toEqual({
      encoding: 'GSM-7',
      charCount: 160,
      pduCount: 1,
      maxPerSegment: 160,
      remainingInSegment: 0,
    });

    const at161 = analyzeSmsText('A'.repeat(161));
    expect(at161).toEqual({
      encoding: 'GSM-7',
      charCount: 161,
      pduCount: 2,
      maxPerSegment: 153,
      remainingInSegment: 145,
    });

    const at306 = analyzeSmsText('A'.repeat(306));
    expect(at306).toEqual({
      encoding: 'GSM-7',
      charCount: 306,
      pduCount: 2,
      maxPerSegment: 153,
      remainingInSegment: 0,
    });

    const at307 = analyzeSmsText('A'.repeat(307));
    expect(at307).toEqual({
      encoding: 'GSM-7',
      charCount: 307,
      pduCount: 3,
      maxPerSegment: 153,
      remainingInSegment: 152,
    });
  });

  it('counts extended GSM-7 characters as 2 septets each', () => {
    const extChars = '^{}\\[~]|€';
    expect(isGsm7Text(extChars)).toBe(true);
    expect(analyzeSmsText(extChars)).toEqual({
      encoding: 'GSM-7',
      charCount: extChars.length * 2,
      pduCount: 1,
      maxPerSegment: 160,
      remainingInSegment: 160 - extChars.length * 2,
    });

    // 158 basic + 1 extended (€ = 2 septets) = 160 septets => 1 PDU
    expect(analyzeSmsText('a'.repeat(158) + '€')).toEqual({
      encoding: 'GSM-7',
      charCount: 160,
      pduCount: 1,
      maxPerSegment: 160,
      remainingInSegment: 0,
    });

    // 159 basic + 1 extended (€ = 2 septets) = 161 septets => 2 PDUs
    expect(analyzeSmsText('a'.repeat(159) + '€')).toEqual({
      encoding: 'GSM-7',
      charCount: 161,
      pduCount: 2,
      maxPerSegment: 153,
      remainingInSegment: 145,
    });
  });

  it('handles Cyrillic UCS-2 single and multipart boundaries (70 vs 71, 134 vs 135)', () => {
    const at70 = analyzeSmsText('Ж'.repeat(70));
    expect(at70).toEqual({
      encoding: 'UCS-2',
      charCount: 70,
      pduCount: 1,
      maxPerSegment: 70,
      remainingInSegment: 0,
    });

    const at71 = analyzeSmsText('Ж'.repeat(71));
    expect(at71).toEqual({
      encoding: 'UCS-2',
      charCount: 71,
      pduCount: 2,
      maxPerSegment: 67,
      remainingInSegment: 63,
    });

    const at134 = analyzeSmsText('Ж'.repeat(134));
    expect(at134).toEqual({
      encoding: 'UCS-2',
      charCount: 134,
      pduCount: 2,
      maxPerSegment: 67,
      remainingInSegment: 0,
    });

    const at135 = analyzeSmsText('Ж'.repeat(135));
    expect(at135).toEqual({
      encoding: 'UCS-2',
      charCount: 135,
      pduCount: 3,
      maxPerSegment: 67,
      remainingInSegment: 66,
    });
  });

  it('switches to UCS-2 when Latin text contains any non-GSM-7 character', () => {
    const mixed = 'Hello Привет!';
    expect(isGsm7Text(mixed)).toBe(false);
    expect(analyzeSmsText(mixed)).toEqual({
      encoding: 'UCS-2',
      charCount: 13,
      pduCount: 1,
      maxPerSegment: 70,
      remainingInSegment: 57,
    });
  });

  it('counts emojis using UTF-16 code units (surrogate pairs = 2)', () => {
    const singleEmoji = analyzeSmsText('😀');
    expect(singleEmoji).toEqual({
      encoding: 'UCS-2',
      charCount: 2,
      pduCount: 1,
      maxPerSegment: 70,
      remainingInSegment: 68,
    });

    // 35 emojis = 70 UTF-16 code units => 1 PDU
    expect(analyzeSmsText('😀'.repeat(35))).toEqual({
      encoding: 'UCS-2',
      charCount: 70,
      pduCount: 1,
      maxPerSegment: 70,
      remainingInSegment: 0,
    });

    // 36 emojis = 72 UTF-16 code units => seg 1 fits 33 emojis (66 units, cannot split #34),
    // seg 2 holds 3 emojis (6 units) => 67 - 6 = 61 remaining
    expect(analyzeSmsText('😀'.repeat(36))).toEqual({
      encoding: 'UCS-2',
      charCount: 72,
      pduCount: 2,
      maxPerSegment: 67,
      remainingInSegment: 61,
    });
  });

  it('never splits GSM-7 extended chars or UCS-2 surrogate pairs across multipart boundaries', () => {
    // GSM-7: 152 basic + '€' (2 septets) + 152 basic = 306 septets total,
    // but '€' cannot be split at septet 153 -> seg 1: 152, seg 2: 2+151=153, seg 3: 1 -> 3 PDUs
    expect(analyzeSmsText('a'.repeat(152) + '€' + 'a'.repeat(152))).toEqual({
      encoding: 'GSM-7',
      charCount: 306,
      pduCount: 3,
      maxPerSegment: 153,
      remainingInSegment: 152,
    });

    // UCS-2: 66 Cyrillic + '😀' (2 UTF-16 units) + 66 Cyrillic = 134 code units total,
    // but surrogate pair cannot be split at unit 67 -> seg 1: 66, seg 2: 2+65=67, seg 3: 1 -> 3 PDUs
    expect(analyzeSmsText('Ж'.repeat(66) + '😀' + 'Ж'.repeat(66))).toEqual({
      encoding: 'UCS-2',
      charCount: 134,
      pduCount: 3,
      maxPerSegment: 67,
      remainingInSegment: 66,
    });
  });
});
