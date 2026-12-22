import { ZodError } from 'zod';
import { config } from '../config/index.js';
import { AppError } from '../utils/errors.js';

function formatZodIssues(error) {
  return error.issues.map((issue) => ({
    path: issue.path.join('.'),
    message: issue.message,
    code: issue.code,
  }));
}

function sendErrorResponse(res, statusCode, code, message, details = {}) {
  return res.status(statusCode).json({
    error: {
      code,
      message,
      details,
    },
  });
}

export function notFoundHandler(req, _res, next) {
  next(
    AppError.notFound(`Route not found: ${req.method} ${req.originalUrl}`, {
      method: req.method,
      path: req.originalUrl,
    }),
  );
}

export function errorHandler(err, _req, res, _next) {
  if (err instanceof AppError) {
    return sendErrorResponse(
      res,
      err.statusCode,
      err.code,
      err.message,
      err.details ?? {},
    );
  }

  if (err instanceof ZodError) {
    return sendErrorResponse(
      res,
      400,
      'VALIDATION_ERROR',
      'Request validation failed',
      { issues: formatZodIssues(err) },
    );
  }

  if (
    err instanceof SyntaxError &&
    err.status === 400 &&
    ('body' in err || err.type === 'entity.parse.failed')
  ) {
    return sendErrorResponse(
      res,
      400,
      'INVALID_JSON',
      'Malformed JSON request body',
      {},
    );
  }

  if (err && typeof err.code === 'string') {
    if (err.code === '23505') {
      return sendErrorResponse(
        res,
        409,
        'CONFLICT',
        'Resource already exists',
        {
          ...(err.constraint ? { constraint: err.constraint } : {}),
          ...(err.detail ? { detail: err.detail } : {}),
        },
      );
    }

    if (err.code === '23514') {
      return sendErrorResponse(
        res,
        409,
        'CONSTRAINT_VIOLATION',
        'Database constraint violation',
        {
          ...(err.constraint ? { constraint: err.constraint } : {}),
          ...(err.detail ? { detail: err.detail } : {}),
        },
      );
    }

    if (err.code === '22P02') {
      return sendErrorResponse(
        res,
        400,
        'INVALID_INPUT',
        'Invalid input syntax',
        {
          ...(err.detail ? { detail: err.detail } : {}),
        },
      );
    }
  }

  const isProduction = config.nodeEnv === 'production';
  const message = isProduction
    ? 'An unexpected error occurred'
    : err?.message || 'An unexpected error occurred';
  const details =
    !isProduction && err?.stack ? { stack: err.stack } : {};

  return sendErrorResponse(res, 500, 'INTERNAL_ERROR', message, details);
}

export default errorHandler;
