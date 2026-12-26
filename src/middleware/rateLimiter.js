import { randomUUID } from 'node:crypto';
import { getRedisClient } from '../redis/client.js';
import { AppError } from '../utils/errors.js';
import { verifyToken } from '../utils/jwt.js';

export const DEFAULT_WINDOW_MS = 60_000;

export const ROLE_LIMITS = {
  customer: 60,
  restaurant: 120,
  rider: 180,
  admin: 600,
  anonymous: 60,
};

const RIDER_LOCATION_REGEX = /^\/api\/riders\/[^/]+\/location\/?$/i;

let lastRedisWarnAt = 0;
const WARN_THROTTLE_MS = 10_000;

function logRedisWarning(err) {
  const now = Date.now();
  if (now - lastRedisWarnAt >= WARN_THROTTLE_MS) {
    lastRedisWarnAt = now;
    console.warn(
      `[rateLimiter] Redis unavailable, failing open: ${err?.message || err}`,
    );
  }
}

export function isExemptPath(path, _method) {
  if (typeof path !== 'string' || path.length === 0) {
    return false;
  }

  const normalized = path.split('?')[0];

  if (normalized === '/health' || normalized === '/health/') {
    return true;
  }

  if (normalized === '/docs' || normalized.startsWith('/docs/')) {
    return true;
  }

  if (normalized === '/dashboard' || normalized.startsWith('/dashboard/')) {
    return true;
  }

  if (normalized === '/api/eval' || normalized.startsWith('/api/eval/')) {
    return true;
  }

  if (
    normalized === '/api/payments/webhook' ||
    normalized === '/api/payments/webhook/'
  ) {
    return true;
  }

  if (RIDER_LOCATION_REGEX.test(normalized)) {
    return true;
  }

  return false;
}

export function extractIdentity(req) {
  const authHeader = req?.headers?.authorization;

  if (typeof authHeader === 'string' && authHeader.length > 0) {
    const [scheme, token] = authHeader.split(' ');

    if (scheme && scheme.toLowerCase() === 'bearer' && token) {
      try {
        const decoded = verifyToken(token);
        if (
          decoded &&
          typeof decoded === 'object' &&
          decoded.sub &&
          typeof decoded.role === 'string'
        ) {
          return {
            role: decoded.role,
            id: String(decoded.sub),
          };
        }
      } catch {
        // Non-fatal: let downstream auth middleware return 401 on protected routes.
      }
    }
  }

  return {
    role: 'anonymous',
    id: req?.ip || 'unknown',
  };
}

export async function checkSlidingWindow({
  redis,
  key,
  windowMs = DEFAULT_WINDOW_MS,
  maxRequests,
  nowMs = Date.now(),
}) {
  const member = `${nowMs}-${randomUUID()}`;
  const windowStart = nowMs - windowMs;

  const pipeline = redis.pipeline();
  pipeline.zremrangebyscore(key, 0, windowStart);
  pipeline.zadd(key, nowMs, member);
  pipeline.zcard(key);
  pipeline.pexpire(key, windowMs);

  const results = await pipeline.exec();

  if (!Array.isArray(results)) {
    throw new Error('Redis pipeline returned unexpected result');
  }

  for (const [err] of results) {
    if (err) {
      throw err;
    }
  }

  const count = Number(results[2]?.[1] ?? 0);

  if (count > maxRequests) {
    await redis.zrem(key, member);
    const oldest = await redis.zrange(key, 0, 0, 'WITHSCORES');
    const oldestMs =
      Array.isArray(oldest) && oldest.length >= 2 ? Number(oldest[1]) : nowMs;
    const retryAfterSec = Math.max(
      1,
      Math.ceil((oldestMs + windowMs - nowMs) / 1000),
    );

    return {
      allowed: false,
      limit: maxRequests,
      remaining: 0,
      retryAfterSec,
      count: Math.max(0, count - 1),
    };
  }

  return {
    allowed: true,
    limit: maxRequests,
    remaining: Math.max(0, maxRequests - count),
    retryAfterSec: 0,
    count,
  };
}

export function rateLimiter(options = {}) {
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const limits = { ...ROLE_LIMITS, ...(options.limits || {}) };
  const getRedis = options.getRedis ?? getRedisClient;
  const keyPrefix = options.keyPrefix ?? 'rl';

  return async function rateLimiterMiddleware(req, res, next) {
    const reqPath = req.originalUrl || req.path || '';

    if (isExemptPath(reqPath, req.method)) {
      return next();
    }

    const { role, id } = extractIdentity(req);
    const maxRequests = limits[role] ?? limits.anonymous;
    const key = `${keyPrefix}:${role}:${id}`;

    try {
      const redis = getRedis();
      const result = await checkSlidingWindow({
        redis,
        key,
        windowMs,
        maxRequests,
      });

      res.set('X-RateLimit-Limit', String(result.limit));
      res.set('X-RateLimit-Remaining', String(result.remaining));

      if (!result.allowed) {
        res.set('Retry-After', String(result.retryAfterSec));
        return next(
          new AppError(
            429,
            'RATE_LIMIT_EXCEEDED',
            'Too many requests, please try again later',
            {
              retry_after_seconds: result.retryAfterSec,
              limit: result.limit,
              role,
            },
          ),
        );
      }

      return next();
    } catch (err) {
      logRedisWarning(err);
      return next();
    }
  };
}

export default rateLimiter;
