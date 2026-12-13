export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function badRequest(message: string, code = 'BAD_REQUEST', details?: unknown): AppError {
  return new AppError(400, code, message, details);
}

export function unauthorized(message = 'Требуется авторизация', code = 'UNAUTHORIZED'): AppError {
  return new AppError(401, code, message);
}

export function forbidden(message = 'Доступ запрещён', code = 'FORBIDDEN'): AppError {
  return new AppError(403, code, message);
}

export function notFound(message = 'Запись не найдена', code = 'NOT_FOUND'): AppError {
  return new AppError(404, code, message);
}

export function conflict(message: string, code = 'CONFLICT', details?: unknown): AppError {
  return new AppError(409, code, message, details);
}

export function tooManyRequests(
  message = 'Слишком много запросов. Попробуйте позже.',
  retryAfterSec?: number,
): AppError {
  return new AppError(
    429,
    'TOO_MANY_REQUESTS',
    message,
    retryAfterSec !== undefined ? { retryAfterSec } : undefined,
  );
}

/**
 * Sanitizes any upstream/provider error before exposing to client portal.
 * Guarantees zero mention of upstream provider names or internal details.
 */
export function sanitizeClientError(raw?: string | null): string {
  if (!raw) return 'Не удалось доставить сообщение';
  const lower = raw.toLowerCase();
  // Upstream gateway balance/funds errors belong to the carrier account, never the client's balance
  if (
    lower.includes('insufficient') ||
    lower.includes('balance') ||
    lower.includes('баланс') ||
    lower.includes('funds') ||
    lower.includes('средств')
  ) {
    return 'Временная ошибка оператора связи. Повторите попытку позже или обратитесь в поддержку';
  }
  if (lower.includes('invalid') || lower.includes('number') || lower.includes('номер')) {
    return 'Некорректный номер получателя или направление недоступно';
  }
  if (lower.includes('timeout') || lower.includes('network') || lower.includes('503') || lower.includes('502')) {
    return 'Временная ошибка оператора связи';
  }
  if (lower.includes('forbidden') || lower.includes('403') || lower.includes('direction')) {
    return 'Отправка по данному направлению недоступна для этого номера';
  }
  return 'Сообщение не доставлено оператором связи';
}
