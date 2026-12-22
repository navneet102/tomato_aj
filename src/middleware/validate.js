import { AppError } from '../utils/errors.js';

const TARGETS = ['body', 'query', 'params'];

function assignValidatedValue(req, target, value) {
  const descriptor =
    Object.getOwnPropertyDescriptor(req, target) ??
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(req), target);

  if (!descriptor || descriptor.writable || descriptor.set) {
    try {
      req[target] = value;
      return;
    } catch {
      // Fall through if Express defines target as read-only getter (e.g. Express 5 req.query)
    }
  }

  Object.defineProperty(req, target, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

export function validate(schemas = {}) {
  return (req, _res, next) => {
    const validated = {};
    const issues = [];

    for (const target of TARGETS) {
      const schema = schemas[target];
      if (!schema) continue;

      const result = schema.safeParse(req[target]);

      if (!result.success) {
        for (const issue of result.error.issues) {
          issues.push({
            location: target,
            path: issue.path.join('.'),
            message: issue.message,
            code: issue.code,
          });
        }
      } else {
        validated[target] = result.data;
        assignValidatedValue(req, target, result.data);
      }
    }

    if (issues.length > 0) {
      return next(
        new AppError(
          400,
          'VALIDATION_ERROR',
          'Request validation failed',
          issues,
        ),
      );
    }

    req.validated = validated;
    return next();
  };
}

export default validate;
