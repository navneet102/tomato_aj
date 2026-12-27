import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { config } from '../src/config/index.js';
import {
  ORDER_STATUSES,
  assertValidTransition,
  canTransition,
} from '../src/services/orderStateMachine.js';
import {
  computeSignature,
  verifyWebhookSignature,
} from '../src/utils/webhookSignature.js';
import {
  DEFAULT_PREP_SECONDS,
  PICKUP_BUFFER_SECONDS,
  calculateLegAwareEtaSeconds,
} from '../src/services/etaService.js';
import {
  DELAY_REASONS,
  DISPATCH_DELAY_THRESHOLD_SECONDS,
  KITCHEN_DELAY_THRESHOLD_SECONDS,
  RIDER_TRANSIT_DELAY_THRESHOLD_SECONDS,
  classifyOrderDelay,
} from '../src/services/delayClassifier.js';
import {
  MAX_DETOUR_KM,
  computeBatchDetourKm,
  scoreDispatchCandidate,
} from '../src/services/batchingService.js';
import {
  computeSurgeMultiplier,
  getZoneId,
} from '../src/services/surgeService.js';
import {
  checkSlidingWindow,
  isExemptPath,
} from '../src/middleware/rateLimiter.js';
import { hashRequestPayload } from '../src/services/orderService.js';

const app = createApp();

describe('orderStateMachine', () => {
  it('allows the full happy path when paid', () => {
    expect(() =>
      assertValidTransition(
        ORDER_STATUSES.PLACED,
        ORDER_STATUSES.ACCEPTED,
        'SUCCEEDED',
      ),
    ).not.toThrow();
    expect(() =>
      assertValidTransition(ORDER_STATUSES.ACCEPTED, ORDER_STATUSES.READY),
    ).not.toThrow();
    expect(() =>
      assertValidTransition(ORDER_STATUSES.READY, ORDER_STATUSES.PICKED_UP),
    ).not.toThrow();
    expect(() =>
      assertValidTransition(ORDER_STATUSES.PICKED_UP, ORDER_STATUSES.DELIVERED),
    ).not.toThrow();
  });

  it('blocks PLACED -> ACCEPTED when unpaid with PAYMENT_REQUIRED', () => {
    expect(() =>
      assertValidTransition(
        ORDER_STATUSES.PLACED,
        ORDER_STATUSES.ACCEPTED,
        'PENDING',
      ),
    ).toThrow(expect.objectContaining({ statusCode: 409, code: 'PAYMENT_REQUIRED' }));

    expect(() =>
      assertValidTransition(
        ORDER_STATUSES.PLACED,
        ORDER_STATUSES.ACCEPTED,
        'FAILED',
      ),
    ).toThrow(expect.objectContaining({ statusCode: 409, code: 'PAYMENT_REQUIRED' }));
  });

  it('blocks cancellation after pickup with CANNOT_CANCEL_AFTER_PICKUP', () => {
    expect(() =>
      assertValidTransition(ORDER_STATUSES.PICKED_UP, ORDER_STATUSES.CANCELLED),
    ).toThrow(
      expect.objectContaining({
        statusCode: 409,
        code: 'CANNOT_CANCEL_AFTER_PICKUP',
      }),
    );

    expect(() =>
      assertValidTransition(ORDER_STATUSES.DELIVERED, ORDER_STATUSES.CANCELLED),
    ).toThrow(
      expect.objectContaining({
        statusCode: 409,
        code: 'CANNOT_CANCEL_AFTER_PICKUP',
      }),
    );
  });

  it('allows cancellation before pickup', () => {
    for (const status of [
      ORDER_STATUSES.PLACED,
      ORDER_STATUSES.ACCEPTED,
      ORDER_STATUSES.READY,
    ]) {
      expect(canTransition(status, ORDER_STATUSES.CANCELLED)).toBe(true);
      expect(() =>
        assertValidTransition(status, ORDER_STATUSES.CANCELLED),
      ).not.toThrow();
    }
  });

  it('blocks invalid and backward transitions', () => {
    const invalidPairs = [
      [ORDER_STATUSES.PLACED, ORDER_STATUSES.READY],
      [ORDER_STATUSES.PLACED, ORDER_STATUSES.DELIVERED],
      [ORDER_STATUSES.READY, ORDER_STATUSES.ACCEPTED],
      [ORDER_STATUSES.DELIVERED, ORDER_STATUSES.PICKED_UP],
      [ORDER_STATUSES.CANCELLED, ORDER_STATUSES.ACCEPTED],
    ];

    for (const [from, to] of invalidPairs) {
      expect(canTransition(from, to)).toBe(false);
      expect(() => assertValidTransition(from, to, 'SUCCEEDED')).toThrow(
        expect.objectContaining({
          statusCode: 409,
          code: 'INVALID_STATE_TRANSITION',
        }),
      );
    }
  });
});

describe('webhookSignature', () => {
  const secret = 'whsec_unit_test_secret';
  const nowSeconds = 1_700_000_000;
  const rawBody = Buffer.from(
    JSON.stringify({ id: 'evt_1', type: 'payment.succeeded', data: { order_id: '00000000-0000-0000-0000-000000000001' } }),
    'utf8',
  );

  it('verifies a valid HMAC-SHA256 signature', () => {
    const sig = computeSignature(secret, nowSeconds, rawBody);
    const result = verifyWebhookSignature({
      header: `t=${nowSeconds},v1=${sig}`,
      rawBody,
      secret,
      nowSeconds,
    });
    expect(result).toEqual({ ok: true, timestamp: nowSeconds });
  });

  it('rejects a single-byte altered body with INVALID_SIGNATURE', () => {
    const sig = computeSignature(secret, nowSeconds, rawBody);
    const tampered = Buffer.from(rawBody);
    tampered[tampered.length - 2] = tampered[tampered.length - 2] === 49 ? 50 : 49;

    const result = verifyWebhookSignature({
      header: `t=${nowSeconds},v1=${sig}`,
      rawBody: tampered,
      secret,
      nowSeconds,
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('INVALID_SIGNATURE');
  });

  it('rejects a signature computed with the wrong secret', () => {
    const sig = computeSignature('wrong_secret', nowSeconds, rawBody);
    const result = verifyWebhookSignature({
      header: `t=${nowSeconds},v1=${sig}`,
      rawBody,
      secret,
      nowSeconds,
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('INVALID_SIGNATURE');
  });

  it('rejects stale timestamps older than 5 minutes with STALE_WEBHOOK_TIMESTAMP', () => {
    const staleTs = nowSeconds - 301;
    const sig = computeSignature(secret, staleTs, rawBody);
    const result = verifyWebhookSignature({
      header: `t=${staleTs},v1=${sig}`,
      rawBody,
      secret,
      nowSeconds,
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('STALE_WEBHOOK_TIMESTAMP');
  });

  it('rejects malformed headers with INVALID_SIGNATURE_HEADER', () => {
    const malformedHeaders = ['', null, undefined, 'invalid', 't=abc,v1=deadbeef', 't=1700000000,v1=not-hex!'];
    for (const header of malformedHeaders) {
      const result = verifyWebhookSignature({
        header,
        rawBody,
        secret,
        nowSeconds,
      });
      expect(result.ok).toBe(false);
      expect(result.code).toBe('INVALID_SIGNATURE_HEADER');
    }
  });
});

describe('HTTP contract (no DB/Redis required)', () => {
  it('POST /api/payments/webhook rejects forged, altered, and missing signatures with 401', async () => {
    const payload = JSON.stringify({
      id: 'evt_http_1',
      type: 'payment.succeeded',
      data: { order_id: '00000000-0000-0000-0000-000000000001', amount: 250 },
    });
    const ts = Math.floor(Date.now() / 1000);

    // Missing signature
    const missingRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .send(payload);
    expect(missingRes.status).toBe(401);
    expect(missingRes.body.error.code).toBe('INVALID_SIGNATURE_HEADER');

    // Forged signature
    const forgedSig = computeSignature('wrong_secret', ts, Buffer.from(payload));
    const forgedRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${ts},v1=${forgedSig}`)
      .send(payload);
    expect(forgedRes.status).toBe(401);
    expect(forgedRes.body.error.code).toBe('INVALID_SIGNATURE');

    // Altered raw body (whitespace change invalidates HMAC)
    const validSig = computeSignature(
      config.webhookSecret,
      ts,
      Buffer.from(payload),
    );
    const alteredPayload = `${payload} `;
    const alteredRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${ts},v1=${validSig}`)
      .send(alteredPayload);
    expect(alteredRes.status).toBe(401);
    expect(alteredRes.body.error.code).toBe('INVALID_SIGNATURE');
  });

  it('GET /health returns 200 ok', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', service: 'tomato-dispatch' });
  });

  it('GET /docs/ serves Swagger UI HTML', async () => {
    const res = await request(app).get('/docs/');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
  });

  it('GET /docs/openapi.json contains all 12 contract routes', async () => {
    const res = await request(app).get('/docs/openapi.json');
    expect(res.status).toBe(200);

    const expectedRoutes = [
      '/health',
      '/api/eval/actors',
      '/api/orders',
      '/api/orders/{id}',
      '/api/orders/{id}/status',
      '/api/orders/{id}/track',
      '/api/payments/webhook',
      '/api/riders/{id}/location',
      '/api/riders/{id}/offers',
      '/api/riders/{id}/offers/{offerId}/accept',
      '/api/support/ask',
      '/api/ops/surge',
    ];

    const paths = Object.keys(res.body.paths ?? {});
    expect(paths.length).toBe(12);
    for (const route of expectedRoutes) {
      expect(paths).toContain(route);
    }
  });
});

describe('etaService', () => {
  const restaurantCoords = { lat: 28.6139, lng: 77.209 };
  const dropoffCoords = { lat: 28.6339, lng: 77.209 };
  const riderCoords = { lat: 28.6039, lng: 77.209 };

  it('returns 0 for DELIVERED and null for CANCELLED', () => {
    expect(
      calculateLegAwareEtaSeconds({
        status: 'DELIVERED',
        riderCoords,
        restaurantCoords,
        dropoffCoords,
      }),
    ).toBe(0);
    expect(
      calculateLegAwareEtaSeconds({
        status: 'CANCELLED',
        riderCoords,
        restaurantCoords,
        dropoffCoords,
      }),
    ).toBeNull();
  });

  it('computes leg-aware ETA for PLACED, ACCEPTED, READY (with/without rider), and PICKED_UP', () => {
    const placed = calculateLegAwareEtaSeconds({
      status: 'PLACED',
      restaurantCoords,
      dropoffCoords,
      speedKmh: 20,
    });
    const accepted = calculateLegAwareEtaSeconds({
      status: 'ACCEPTED',
      restaurantCoords,
      dropoffCoords,
      speedKmh: 20,
    });
    const readyNoRider = calculateLegAwareEtaSeconds({
      status: 'READY',
      restaurantCoords,
      dropoffCoords,
      speedKmh: 20,
    });
    const readyWithRider = calculateLegAwareEtaSeconds({
      status: 'READY',
      riderCoords,
      restaurantCoords,
      dropoffCoords,
      speedKmh: 20,
    });
    const pickedUp = calculateLegAwareEtaSeconds({
      status: 'PICKED_UP',
      riderCoords: restaurantCoords,
      restaurantCoords,
      dropoffCoords,
      speedKmh: 20,
    });

    expect(placed).toBe(accepted);
    expect(placed).toBeGreaterThan(DEFAULT_PREP_SECONDS + PICKUP_BUFFER_SECONDS);
    expect(readyNoRider).toBe(placed - DEFAULT_PREP_SECONDS);
    expect(readyWithRider).toBeGreaterThan(readyNoRider);
    expect(pickedUp).toBeLessThan(readyNoRider);
    expect(pickedUp).toBe(readyNoRider - PICKUP_BUFFER_SECONDS);
  });

  it('clamps speed to [10, 40] km/h', () => {
    const etaTooSlow = calculateLegAwareEtaSeconds({
      status: 'PICKED_UP',
      riderCoords: restaurantCoords,
      dropoffCoords,
      speedKmh: 2,
    });
    const etaMin = calculateLegAwareEtaSeconds({
      status: 'PICKED_UP',
      riderCoords: restaurantCoords,
      dropoffCoords,
      speedKmh: 10,
    });
    const etaTooFast = calculateLegAwareEtaSeconds({
      status: 'PICKED_UP',
      riderCoords: restaurantCoords,
      dropoffCoords,
      speedKmh: 120,
    });
    const etaMax = calculateLegAwareEtaSeconds({
      status: 'PICKED_UP',
      riderCoords: restaurantCoords,
      dropoffCoords,
      speedKmh: 40,
    });

    expect(etaTooSlow).toBe(etaMin);
    expect(etaTooFast).toBe(etaMax);
  });
});

describe('delayClassifier', () => {
  const nowMs = Date.UTC(2026, 0, 1, 12, 0, 0);

  it('classifies all 5 deterministic delay reasons', () => {
    // 1. PAYMENT_PENDING
    expect(
      classifyOrderDelay({
        order: {
          status: 'PLACED',
          payment_status: 'PENDING',
          created_at: new Date(nowMs - 60_000),
        },
        nowMs,
      }).delay_reason,
    ).toBe(DELAY_REASONS.PAYMENT_PENDING);

    // 2. KITCHEN_DELAY
    expect(
      classifyOrderDelay({
        order: {
          status: 'ACCEPTED',
          payment_status: 'SUCCEEDED',
          updated_at: new Date(nowMs - (KITCHEN_DELAY_THRESHOLD_SECONDS + 10) * 1000),
        },
        nowMs,
      }).delay_reason,
    ).toBe(DELAY_REASONS.KITCHEN_DELAY);

    // 3. DISPATCH_DELAY
    expect(
      classifyOrderDelay({
        order: {
          status: 'READY',
          payment_status: 'SUCCEEDED',
          rider_id: null,
          updated_at: new Date(nowMs - (DISPATCH_DELAY_THRESHOLD_SECONDS + 10) * 1000),
        },
        nowMs,
      }).delay_reason,
    ).toBe(DELAY_REASONS.DISPATCH_DELAY);

    // 4. RIDER_TRANSIT_DELAY (by elapsed time and by ETA)
    expect(
      classifyOrderDelay({
        order: {
          status: 'PICKED_UP',
          payment_status: 'SUCCEEDED',
          rider_id: 'rider-1',
          updated_at: new Date(nowMs - (RIDER_TRANSIT_DELAY_THRESHOLD_SECONDS + 10) * 1000),
        },
        nowMs,
      }).delay_reason,
    ).toBe(DELAY_REASONS.RIDER_TRANSIT_DELAY);

    expect(
      classifyOrderDelay({
        order: {
          status: 'PICKED_UP',
          payment_status: 'SUCCEEDED',
          rider_id: 'rider-1',
          updated_at: new Date(nowMs - 60_000),
        },
        etaSeconds: RIDER_TRANSIT_DELAY_THRESHOLD_SECONDS + 60,
        nowMs,
      }).delay_reason,
    ).toBe(DELAY_REASONS.RIDER_TRANSIT_DELAY);

    // 5. ON_TIME
    expect(
      classifyOrderDelay({
        order: {
          status: 'ACCEPTED',
          payment_status: 'SUCCEEDED',
          updated_at: new Date(nowMs - 60_000),
        },
        nowMs,
      }).delay_reason,
    ).toBe(DELAY_REASONS.ON_TIME);

    expect(
      classifyOrderDelay({
        order: {
          status: 'DELIVERED',
          payment_status: 'SUCCEEDED',
        },
        nowMs,
      }).delay_reason,
    ).toBe(DELAY_REASONS.ON_TIME);
  });
});

describe('batchingService', () => {
  const riderCoords = { lat: 28.6139, lng: 77.209 };
  const existingOrder = {
    id: 'order-existing',
    status: 'READY',
    restaurant_lat: 28.614,
    restaurant_lng: 77.209,
    dropoff_lat: 28.624,
    dropoff_lng: 77.209,
  };

  it('accepts co-located batch detour < 1.5 km', () => {
    const nearbyCandidate = {
      id: 'order-near',
      restaurant_lat: 28.6145,
      restaurant_lng: 77.2095,
      dropoff_lat: 28.625,
      dropoff_lng: 77.2095,
    };

    const result = computeBatchDetourKm({
      riderCoords,
      existingOrder,
      candidateOrder: nearbyCandidate,
    });
    expect(result.eligible).toBe(true);
    expect(result.detour_km).toBeLessThan(MAX_DETOUR_KM);
  });

  it('rejects far batch detour >= 1.5 km', () => {
    const farCandidate = {
      id: 'order-far',
      restaurant_lat: 28.68,
      restaurant_lng: 77.28,
      dropoff_lat: 28.72,
      dropoff_lng: 77.31,
    };

    const result = computeBatchDetourKm({
      riderCoords,
      existingOrder,
      candidateOrder: farCandidate,
    });
    expect(result.eligible).toBe(false);
    expect(result.detour_km).toBeGreaterThanOrEqual(MAX_DETOUR_KM);
  });

  it('favors batching score when preferBatching is true', () => {
    const nearbyCandidate = {
      id: 'order-near',
      restaurant_lat: 28.615,
      restaurant_lng: 77.211,
      dropoff_lat: 28.626,
      dropoff_lng: 77.212,
    };
    const candidate = { lat: riderCoords.lat, lng: riderCoords.lng, distance_km: 0.2 };
    const riderMeta = { capacity: 2 };

    const normal = scoreDispatchCandidate({
      candidate,
      riderMeta,
      activeOrders: [existingOrder],
      newOrder: nearbyCandidate,
      preferBatching: false,
    });
    const surged = scoreDispatchCandidate({
      candidate,
      riderMeta,
      activeOrders: [existingOrder],
      newOrder: nearbyCandidate,
      preferBatching: true,
    });

    expect(normal.eligible).toBe(true);
    expect(surged.eligible).toBe(true);
    expect(surged.is_batch).toBe(true);
    expect(surged.score).toBeLessThan(normal.score);
  });
});

describe('surgeService', () => {
  it('computes deterministic zone grid IDs', () => {
    expect(getZoneId(28.6139, 77.209)).toBe('2861_7720');
    expect(getZoneId(28.6199, 77.2001)).toBe('2861_7720');
    expect(getZoneId(28.6201, 77.2001)).toBe('2862_7720');
  });

  it('activates surge when demand_ratio > 1.5 and caps multiplier at 2.0', () => {
    const normal = computeSurgeMultiplier(3, 2); // ratio 1.5 -> not active
    expect(normal.demand_ratio).toBe(1.5);
    expect(normal.surge_active).toBe(false);
    expect(normal.surge_multiplier).toBe(1.0);
    expect(normal.prefer_batching).toBe(false);

    const active = computeSurgeMultiplier(4, 2); // ratio 2.0 -> active
    expect(active.demand_ratio).toBe(2);
    expect(active.surge_active).toBe(true);
    expect(active.surge_multiplier).toBeGreaterThanOrEqual(1.25);
    expect(active.surge_multiplier).toBeLessThanOrEqual(2.0);
    expect(active.prefer_batching).toBe(true);

    const capped = computeSurgeMultiplier(50, 2); // ratio 25 -> capped at 2.0
    expect(capped.surge_active).toBe(true);
    expect(capped.surge_multiplier).toBe(2.0);
  });
});

describe('rateLimiter', () => {
  it('exempts /api/eval/*, /api/payments/webhook, and /api/riders/:id/location', () => {
    expect(isExemptPath('/api/eval/actors')).toBe(true);
    expect(isExemptPath('/api/eval/reset')).toBe(true);
    expect(isExemptPath('/api/payments/webhook')).toBe(true);
    expect(isExemptPath('/api/payments/webhook?foo=bar')).toBe(true);
    expect(isExemptPath('/api/riders/123e4567-e89b-12d3-a456-426614174000/location')).toBe(true);
    expect(isExemptPath('/health')).toBe(true);
    expect(isExemptPath('/docs/openapi.json')).toBe(true);

    expect(isExemptPath('/api/orders')).toBe(false);
    expect(isExemptPath('/api/riders/123/offers')).toBe(false);
    expect(isExemptPath('/api/support/ask')).toBe(false);
  });

  it('allows requests within limit and blocks excess with retryAfterSec', async () => {
    const store = new Map();

    const mockRedis = {
      pipeline() {
        const ops = [];
        return {
          zremrangebyscore(key, min, max) {
            ops.push(() => {
              const entries = (store.get(key) ?? []).filter(
                (item) => item.score < min || item.score > max,
              );
              store.set(key, entries);
              return [null, 0];
            });
            return this;
          },
          zadd(key, score, member) {
            ops.push(() => {
              const entries = store.get(key) ?? [];
              entries.push({ score, member });
              store.set(key, entries);
              return [null, 1];
            });
            return this;
          },
          zcard(key) {
            ops.push(() => [null, (store.get(key) ?? []).length]);
            return this;
          },
          pexpire() {
            ops.push(() => [null, 1]);
            return this;
          },
          async exec() {
            return ops.map((fn) => fn());
          },
        };
      },
      async zrem(key, member) {
        const entries = (store.get(key) ?? []).filter((e) => e.member !== member);
        store.set(key, entries);
        return 1;
      },
      async zrange(key, start, end, withScores) {
        const entries = [...(store.get(key) ?? [])].sort((a, b) => a.score - b.score);
        const slice = entries.slice(start, end + 1);
        if (withScores === 'WITHSCORES') {
          return slice.flatMap((e) => [e.member, String(e.score)]);
        }
        return slice.map((e) => e.member);
      },
    };

    const nowMs = 1_700_000_000_000;
    const first = await checkSlidingWindow({
      redis: mockRedis,
      key: 'rl:customer:u1',
      windowMs: 60_000,
      maxRequests: 2,
      nowMs,
    });
    expect(first.allowed).toBe(true);
    expect(first.remaining).toBe(1);

    const second = await checkSlidingWindow({
      redis: mockRedis,
      key: 'rl:customer:u1',
      windowMs: 60_000,
      maxRequests: 2,
      nowMs: nowMs + 1000,
    });
    expect(second.allowed).toBe(true);
    expect(second.remaining).toBe(0);

    const third = await checkSlidingWindow({
      redis: mockRedis,
      key: 'rl:customer:u1',
      windowMs: 60_000,
      maxRequests: 2,
      nowMs: nowMs + 2000,
    });
    expect(third.allowed).toBe(false);
    expect(third.remaining).toBe(0);
    expect(third.retryAfterSec).toBe(58);
  });
});

describe('hashRequestPayload', () => {
  it('produces identical hashes regardless of object key ordering', () => {
    const a = {
      restaurant_id: 'r1',
      total: 500,
      items: [{ name: 'Pizza', qty: 2, price: 250 }],
      dropoff_lat: 28.61,
      dropoff_lng: 77.2,
    };
    const b = {
      dropoff_lng: 77.2,
      items: [{ price: 250, name: 'Pizza', qty: 2 }],
      dropoff_lat: 28.61,
      total: 500,
      restaurant_id: 'r1',
    };

    expect(hashRequestPayload(a)).toBe(hashRequestPayload(b));
  });

  it('produces different hashes for different payloads', () => {
    const a = { restaurant_id: 'r1', total: 500 };
    const b = { restaurant_id: 'r1', total: 501 };
    expect(hashRequestPayload(a)).not.toBe(hashRequestPayload(b));
  });
});
