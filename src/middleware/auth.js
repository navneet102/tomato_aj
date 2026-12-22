import { AppError } from '../utils/errors.js';
import { verifyToken } from '../utils/jwt.js';

export function authenticate(req, _res, next) {
  const authHeader = req.headers?.authorization;

  if (!authHeader || typeof authHeader !== 'string') {
    return next(
      new AppError(401, 'UNAUTHORIZED', 'Missing Authorization header'),
    );
  }

  const [scheme, token] = authHeader.split(' ');

  if (!scheme || scheme.toLowerCase() !== 'bearer' || !token) {
    return next(
      new AppError(
        401,
        'UNAUTHORIZED',
        'Authorization header must use Bearer scheme',
      ),
    );
  }

  try {
    const decoded = verifyToken(token);

    if (!decoded || typeof decoded !== 'object' || !decoded.sub) {
      return next(new AppError(401, 'UNAUTHORIZED', 'Invalid token payload'));
    }

    req.user = {
      id: decoded.sub,
      role: decoded.role,
      ...decoded,
    };

    return next();
  } catch (err) {
    const message =
      err?.name === 'TokenExpiredError' ? 'Token expired' : 'Invalid token';
    return next(new AppError(401, 'UNAUTHORIZED', message));
  }
}

export function requireRoles(...allowedRoles) {
  return (req, _res, next) => {
    if (!req.user || !allowedRoles.includes(req.user.role)) {
      return next(new AppError(403, 'FORBIDDEN', 'Insufficient permissions'));
    }

    return next();
  };
}

export function requireOwnership(getOwnerId) {
  return async (req, _res, next) => {
    try {
      if (!req.user) {
        return next(new AppError(403, 'FORBIDDEN', 'Insufficient permissions'));
      }

      if (req.user.role === 'admin') {
        return next();
      }

      const ownerId = await getOwnerId(req);

      if (ownerId == null || ownerId !== req.user.id) {
        return next(
          new AppError(
            403,
            'FORBIDDEN',
            'You do not have permission to access this resource',
          ),
        );
      }

      return next();
    } catch (err) {
      return next(err);
    }
  };
}
