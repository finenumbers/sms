export type SmsEncoding = 'GSM-7' | 'UCS-2';

export interface SmsAnalysis {
  encoding: SmsEncoding;
  charCount: number;
  pduCount: number;
  maxPerSegment: number;
  remainingInSegment: number;
}

const GSM7_BASIC_CHARS = new Set<string>([
  '@', '£', '$', '¥', 'è', 'é', 'ù', 'ì', 'ò', 'Ç', '\n', 'Ø', 'ø', '\r', 'Å', 'å',
  'Δ', '_', 'Φ', 'Γ', 'Λ', 'Ω', 'Π', 'Ψ', 'Σ', 'Θ', 'Ξ', 'Æ', 'æ', 'ß', 'É',
  ' ', '!', '"', '#', '¤', '%', '&', "'", '(', ')', '*', '+', ',', '-', '.', '/',
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', ':', ';', '<', '=', '>', '?',
  '¡', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O',
  'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z', 'Ä', 'Ö', 'Ñ', 'Ü', '§',
  '¿', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o',
  'p', 'q', 'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z', 'ä', 'ö', 'ñ', 'ü', 'à',
]);

const GSM7_EXTENDED_CHARS = new Set<string>([
  '^', '{', '}', '\\', '[', '~', ']', '|', '€', '\f',
]);

const GSM7_SINGLE_LIMIT = 160;
const GSM7_MULTI_LIMIT = 153;
const UCS2_SINGLE_LIMIT = 70;
const UCS2_MULTI_LIMIT = 67;

export function isGsm7Text(text: string): boolean {
  for (const ch of text) {
    if (!GSM7_BASIC_CHARS.has(ch) && !GSM7_EXTENDED_CHARS.has(ch)) {
      return false;
    }
  }
  return true;
}

export function analyzeSmsText(text: string): SmsAnalysis {
  if (!text || text.length === 0) {
    return {
      encoding: 'GSM-7',
      charCount: 0,
      pduCount: 0,
      maxPerSegment: GSM7_SINGLE_LIMIT,
      remainingInSegment: GSM7_SINGLE_LIMIT,
    };
  }

  let isGsm7 = true;
  let septets = 0;
  const gsmWidths: number[] = [];

  for (const ch of text) {
    if (GSM7_BASIC_CHARS.has(ch)) {
      septets += 1;
      gsmWidths.push(1);
    } else if (GSM7_EXTENDED_CHARS.has(ch)) {
      septets += 2;
      gsmWidths.push(2);
    } else {
      isGsm7 = false;
      break;
    }
  }

  if (isGsm7) {
    if (septets <= GSM7_SINGLE_LIMIT) {
      return {
        encoding: 'GSM-7',
        charCount: septets,
        pduCount: 1,
        maxPerSegment: GSM7_SINGLE_LIMIT,
        remainingInSegment: GSM7_SINGLE_LIMIT - septets,
      };
    }

    // Per GSM 03.38 / 3GPP TS 23.040, an extended 2-septet character (ESC + char)
    // cannot be split across segment boundaries; if only 1 septet remains, it moves to the next segment.
    let pduCount = 1;
    let usedInCurrent = 0;
    for (const width of gsmWidths) {
      if (usedInCurrent + width > GSM7_MULTI_LIMIT) {
        pduCount += 1;
        usedInCurrent = width;
      } else {
        usedInCurrent += width;
      }
    }

    return {
      encoding: 'GSM-7',
      charCount: septets,
      pduCount,
      maxPerSegment: GSM7_MULTI_LIMIT,
      remainingInSegment: GSM7_MULTI_LIMIT - usedInCurrent,
    };
  }

  // UCS-2 uses UTF-16 code units; surrogate pairs (e.g. emojis = 2 code units) cannot be split
  // across multipart SMS segment boundaries.
  const codeUnits = text.length;
  if (codeUnits <= UCS2_SINGLE_LIMIT) {
    return {
      encoding: 'UCS-2',
      charCount: codeUnits,
      pduCount: 1,
      maxPerSegment: UCS2_SINGLE_LIMIT,
      remainingInSegment: UCS2_SINGLE_LIMIT - codeUnits,
    };
  }

  let pduCount = 1;
  let usedInCurrent = 0;
  for (const ch of text) {
    const width = ch.length; // 1 for BMP code point, 2 for UTF-16 surrogate pair
    if (usedInCurrent + width > UCS2_MULTI_LIMIT) {
      pduCount += 1;
      usedInCurrent = width;
    } else {
      usedInCurrent += width;
    }
  }

  return {
    encoding: 'UCS-2',
    charCount: codeUnits,
    pduCount,
    maxPerSegment: UCS2_MULTI_LIMIT,
    remainingInSegment: UCS2_MULTI_LIMIT - usedInCurrent,
  };
}
