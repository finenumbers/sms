export type PhoneDirection = 'ru' | 'intl';

export interface PhoneNormalizationResult {
  valid: boolean;
  normalized: string | null;
  direction: PhoneDirection | null;
  error?: string;
}

const ALLOWED_CHARS_REGEX = /^[+\d\s\-–—().]+$/;
const INVISIBLE_FORMAT_CHARS_REGEX = /[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g;

export function normalizePhone(input: string): PhoneNormalizationResult {
  const raw =
    typeof input === 'string' ? input.replace(INVISIBLE_FORMAT_CHARS_REGEX, '').trim() : '';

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
  const raw =
    typeof value === 'string' ? value.replace(INVISIBLE_FORMAT_CHARS_REGEX, '').trim() : '';
  if (!raw) return '';

  // Keep alphanumeric sender IDs (e.g. "Sberbank", "Alfa123") intact
  if (/[A-Za-zА-Яа-яЁё]/.test(raw)) {
    return raw;
  }

  const hasPlus = raw.startsWith('+');
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 11 && (digits.startsWith('7') || (!hasPlus && digits.startsWith('8')))) {
    return `+7 (${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7, 9)}-${digits.slice(9, 11)}`;
  }
  if (!hasPlus && digits.length === 10 && digits.startsWith('9')) {
    return `+7 (${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6, 8)}-${digits.slice(8, 10)}`;
  }
  // Keep short numeric service codes (e.g. "900", "1010") without "+"
  if (digits.length > 0 && digits.length < 7) {
    return raw;
  }
  return digits.length > 0 ? `+${digits}` : raw;
}

export type RussianDefRejectReason = 'invalid_format' | 'not_russian' | 'not_def';

export interface RussianDefValidationResult {
  valid: boolean;
  normalized: string | null;
  direction: PhoneDirection | null;
  rejectReason?: RussianDefRejectReason;
  error?: string;
}

export function isRussianDefPhone(normalized: string): boolean {
  return /^79\d{9}$/.test(normalized);
}

export function validateRussianDefRecipient(input: string): RussianDefValidationResult {
  const norm = normalizePhone(input);
  if (!norm.valid || !norm.normalized || !norm.direction) {
    const baseErr = norm.error || 'Не удалось нормализовать номер телефона';
    return {
      valid: false,
      normalized: null,
      direction: null,
      rejectReason: 'invalid_format',
      error: `${baseErr}. Требуется российский DEF-номер (+7 9XX XXX-XX-XX)`,
    };
  }

  if (norm.direction !== 'ru') {
    return {
      valid: false,
      normalized: norm.normalized,
      direction: norm.direction,
      rejectReason: 'not_russian',
      error:
        'Отправка разрешена только на российские DEF-номера (+7 9XX XXX-XX-XX). Международные и нероссийские номера не поддерживаются',
    };
  }

  if (!isRussianDefPhone(norm.normalized)) {
    const code = norm.normalized.slice(1, 4);
    return {
      valid: false,
      normalized: norm.normalized,
      direction: 'ru',
      rejectReason: 'not_def',
      error: `Номер ${formatPhoneDisplay(norm.normalized)} не является российским DEF-номером (код ${code}; разрешены только мобильные коды 9XX)`,
    };
  }

  return {
    valid: true,
    normalized: norm.normalized,
    direction: 'ru',
  };
}

export interface BulkPhoneIssue {
  rowNum: number;
  rawPhone: string;
  normalized: string | null;
  reason: RussianDefRejectReason;
  detail: string;
}

export interface BulkDuplicateInfo {
  rowNum: number;
  firstRowNum: number;
  rawPhone: string;
  normalized: string;
}

export interface BulkCleanedRow {
  rowNum: number;
  rowIndex: number;
  rawPhone: string;
  normalizedPhone: string;
  row: Record<string, string>;
}

export interface BulkPhoneAnalysisResult {
  totalRows: number;
  uniqueValidRows: BulkCleanedRow[];
  duplicates: BulkDuplicateInfo[];
  invalidFormatCount: number;
  notRussianCount: number;
  notDefCount: number;
  issues: BulkPhoneIssue[];
  hasBlockingIssues: boolean;
  blockingSummary: string | null;
}

export function analyzeBulkPhoneColumn(
  rows: Record<string, string>[],
  phoneColumn: string,
  rowNumbers?: number[],
): BulkPhoneAnalysisResult {
  const uniqueValidRows: BulkCleanedRow[] = [];
  const duplicates: BulkDuplicateInfo[] = [];
  const issues: BulkPhoneIssue[] = [];
  const firstSeenRowByPhone = new Map<string, number>();

  let invalidFormatCount = 0;
  let notRussianCount = 0;
  let notDefCount = 0;

  rows.forEach((row, idx) => {
    const rawRowNum = rowNumbers?.[idx];
    const rowNum =
      typeof rawRowNum === 'number' && Number.isInteger(rawRowNum) && rawRowNum >= 1
        ? rawRowNum
        : idx + 2; // 1-based Excel row (row 1 = headers)
    const rawPhone = String(row[phoneColumn] ?? '').trim();
    const check = validateRussianDefRecipient(rawPhone);

    if (!check.valid || !check.normalized) {
      const reason = check.rejectReason ?? 'invalid_format';
      if (reason === 'invalid_format') invalidFormatCount += 1;
      else if (reason === 'not_russian') notRussianCount += 1;
      else notDefCount += 1;

      issues.push({
        rowNum,
        rawPhone,
        normalized: check.normalized,
        reason,
        detail: check.error ?? 'Не удалось нормализовать номер в формат российского DEF-номера',
      });
      return;
    }

    const firstRowNum = firstSeenRowByPhone.get(check.normalized);
    if (firstRowNum !== undefined) {
      duplicates.push({
        rowNum,
        firstRowNum,
        rawPhone,
        normalized: check.normalized,
      });
      return;
    }

    firstSeenRowByPhone.set(check.normalized, rowNum);
    uniqueValidRows.push({
      rowNum,
      rowIndex: idx,
      rawPhone,
      normalizedPhone: check.normalized,
      row,
    });
  });

  const hasBlockingIssues = issues.length > 0;
  let blockingSummary: string | null = null;
  if (hasBlockingIssues) {
    const parts: string[] = [];
    if (notDefCount > 0) parts.push(`не DEF-номера РФ: ${notDefCount}`);
    if (notRussianCount > 0) parts.push(`международные/нероссийские: ${notRussianCount}`);
    if (invalidFormatCount > 0) {
      parts.push(`не удалось нормализовать: ${invalidFormatCount}`);
    }
    blockingSummary = `Запуск рассылки заблокирован: найдено ${issues.length} номеров, не соответствующих формату российских DEF-номеров (+7 9XX XXX-XX-XX) (${parts.join(', ')}). Исправьте файл и загрузите его повторно.`;
  }

  return {
    totalRows: rows.length,
    uniqueValidRows,
    duplicates,
    invalidFormatCount,
    notRussianCount,
    notDefCount,
    issues,
    hasBlockingIssues,
    blockingSummary,
  };
}
