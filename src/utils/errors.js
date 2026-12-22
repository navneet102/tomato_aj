export class AppError extends Error {
  constructor(statusCode, code, message, details = {}) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.isOperational = true;

    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, this.constructor);
    }
  }

  static badRequest(message = 'Bad request', details = {}) {
    return new AppError(400, 'BAD_REQUEST', message, details);
  }

  static unauthorized(message = 'Unauthorized', details = {}) {
    return new AppError(401, 'UNAUTHORIZED', message, details);
  }

  static forbidden(message = 'Forbidden', details = {}) {
    return new AppError(403, 'FORBIDDEN', message, details);
  }

  static notFound(message = 'Not found', details = {}) {
    return new AppError(404, 'NOT_FOUND', message, details);
  }

  static conflict(message = 'Conflict', details = {}) {
    return new AppError(409, 'CONFLICT', message, details);
  }

  static tooManyRequests(message = 'Too many requests', details = {}) {
    return new AppError(429, 'TOO_MANY_REQUESTS', message, details);
  }

  static internal(message = 'Internal server error', details = {}) {
    return new AppError(500, 'INTERNAL_ERROR', message, details);
  }
}

export const badRequest = AppError.badRequest;
export const unauthorized = AppError.unauthorized;
export const forbidden = AppError.forbidden;
export const notFound = AppError.notFound;
export const conflict = AppError.conflict;
export const tooManyRequests = AppError.tooManyRequests;
export const internal = AppError.internal;

export default AppError;
