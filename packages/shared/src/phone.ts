export type PhoneDirection = 'ru' | 'intl';

export interface PhoneNormalizationResult {
  valid: boolean;
  normalized: string | null;
  direction: PhoneDirection | null;
  error?: string;
}

const ALLOWED_CHARS_REGEX = /^[+\d\s\-().]+$/;

export function normalizePhone(input: string): PhoneNormalizationResult {
  const raw = typeof input === 'string' ? input.trim() : '';

  if (raw.length === 0) {
    return {
      valid: false,
      normalized: null,
      direction: null,
      error: 'Номер телефона не указан',
    };
  }

  if (!ALLOWED_CHARS_REGEX.test(raw)) {
    return {
      valid: false,
      normalized: null,
      direction: null,
      error: 'Номер содержит недопустимые символы',
    };
  }

  const plusIndex = raw.indexOf('+');
  if (plusIndex > 0 || (plusIndex === 0 && raw.indexOf('+', 1) !== -1)) {
    return {
      valid: false,
      normalized: null,
      direction: null,
      error: 'Некорректное расположение символа +',
    };
  }

  const hasPlus = plusIndex === 0;
  const digits = raw.replace(/\D/g, '');

  if (digits.length === 0) {
    return {
      valid: false,
      normalized: null,
      direction: null,
      error: 'Номер телефона не содержит цифр',
    };
  }

  if (!hasPlus) {
    // 11-digit Russian number starting with 8 -> 7XXXXXXXXXX
    if (digits.length === 11 && digits.startsWith('8')) {
      return {
        valid: true,
        normalized: `7${digits.slice(1)}`,
        direction: 'ru',
      };
    }

    // 10-digit Russian mobile number 9XXXXXXXXX -> 79XXXXXXXXX
    if (digits.length === 10 && digits.startsWith('9')) {
      return {
        valid: true,
        normalized: `7${digits}`,
        direction: 'ru',
      };
    }
  }

  // Numbers in +7 zone must be strictly 11 digits
  if (digits.startsWith('7')) {
    if (digits.length === 11) {
      return {
        valid: true,
        normalized: digits,
        direction: 'ru',
      };
    }
    return {
      valid: false,
      normalized: null,
      direction: null,
      error: 'Российский номер должен содержать 11 цифр',
    };
  }

  if (digits.startsWith('0')) {
    return {
      valid: false,
      normalized: null,
      direction: null,
      error: 'Номер телефона не может начинаться с 0',
    };
  }

  // International E.164 digits (10–15 digits not starting with 7 or 0)
  if (digits.length >= 10 && digits.length <= 15) {
    return {
      valid: true,
      normalized: digits,
      direction: 'intl',
    };
  }

  return {
    valid: false,
    normalized: null,
    direction: null,
    error: 'Некорректная длина номера телефона (ожидается 10–15 цифр)',
  };
}

export function formatPhoneDisplay(value: string): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';

  // Keep alphanumeric sender IDs (e.g. "Sberbank", "Alfa123") intact
  if (/[A-Za-zА-Яа-яЁё]/.test(raw)) {
    return raw;
  }

  const digits = raw.replace(/\D/g, '');
  if (digits.length === 11 && (digits.startsWith('7') || digits.startsWith('8'))) {
    return `+7 (${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7, 9)}-${digits.slice(9, 11)}`;
  }
  if (digits.length === 10 && digits.startsWith('9')) {
    return `+7 (${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6, 8)}-${digits.slice(8, 10)}`;
  }
  // Keep short numeric service codes (e.g. "900", "1010") without "+"
  if (digits.length > 0 && digits.length < 7) {
    return raw;
  }
  return digits.length > 0 ? `+${digits}` : raw;
}
