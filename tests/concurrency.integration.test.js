process.env.ENABLE_EVAL_HOOKS = 'true';

import crypto from 'node:crypto';
import pg from 'pg';
import Redis from 'ioredis';
import request from 'supertest';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';

import { config } from '../src/config/index.js';
import { createApp } from '../src/app.js';
import { closePool, query } from '../src/db/index.js';
import { closeRedis } from '../src/redis/client.js';
import { computeSignature } from '../src/utils/webhookSignature.js';

const PROBE_TIMEOUT_MS = 1500;

let servicesReady = false;
let app;

async function probePostgres() {
  const client = new pg.Client({
    connectionString: config.databaseUrl,
    connectionTimeoutMillis: PROBE_TIMEOUT_MS,
  });
  try {
    await client.connect();
    await client.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {});
  }
}

async function probeRedis() {
  const redis = new Redis(config.redisUrl, {
    lazyConnect: true,
    connectTimeout: PROBE_TIMEOUT_MS,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    retryStrategy: () => null,
  });
  redis.on('error', () => {});
  try {
    await redis.connect();
    await redis.ping();
    return true;
  } catch {
    return false;
  } finally {
    await redis.quit().catch(() => {
      try {
        redis.disconnect();
      } catch {
        // Ignore disconnect error during probe
      }
    });
  }
}

function buildSignedWebhook({ id, type = 'payment.succeeded', orderId, amount = 250, ts = Math.floor(Date.now() / 1000), secret = config.webhookSecret }) {
  const rawBody = JSON.stringify({
    id,
    type,
    data: { order_id: orderId, amount },
  });
  const sig = computeSignature(secret, ts, Buffer.from(rawBody, 'utf8'));
  return { rawBody, header: `t=${ts},v1=${sig}` };
}

async function seedActors({ riders = 1, restaurants = 1, customers = 1, riderCapacity = 2 } = {}) {
  const res = await request(app)
    .post('/api/eval/actors')
    .send({
      riders,
      restaurants,
      customers,
      rider_capacity: riderCapacity,
      near: { lat: 28.6139, lng: 77.209 },
    });
  expect(res.status).toBe(201);
  return res.body;
}

async function createAndPrepareReadyOrder({ customerToken, restaurantId, restaurantToken, idempotencyKey }) {
  const createRes = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${customerToken}`)
    .set('Idempotency-Key', idempotencyKey ?? `ord-${crypto.randomUUID()}`)
    .send({
      restaurant_id: restaurantId,
      items: [{ name: 'Paneer Tikka', qty: 1, price: 250 }],
      dropoff: { lat: 28.6239, lng: 77.219 },
    });
  expect(createRes.status).toBe(201);
  const orderId = createRes.body.id;

  const { rawBody, header } = buildSignedWebhook({
    id: `evt-${crypto.randomUUID()}`,
    orderId,
    amount: 250,
  });
  const payRes = await request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', header)
    .send(rawBody);
  expect(payRes.status).toBe(200);

  const acceptRes = await request(app)
    .post(`/api/orders/${orderId}/status`)
    .set('Authorization', `Bearer ${restaurantToken}`)
    .send({ status: 'ACCEPTED' });
  expect(acceptRes.status).toBe(200);

  const readyRes = await request(app)
    .post(`/api/orders/${orderId}/status`)
    .set('Authorization', `Bearer ${restaurantToken}`)
    .send({ status: 'READY' });
  expect(readyRes.status).toBe(200);

  return orderId;
}

async function insertOffer({ orderId, riderId, expiresInSql = "interval '30 seconds'" }) {
  const offerId = crypto.randomUUID();
  await query(
    `INSERT INTO offers (id, order_id, rider_id, status, expires_at, detour_km)
     VALUES ($1, $2, $3, 'PENDING', NOW() + ${expiresInSql}, 0)`,
    [offerId, orderId, riderId],
  );
  return offerId;
}

describe('Concurrency & Security Integration Tests', () => {
  beforeAll(async () => {
    const [pgOk, redisOk] = await Promise.all([probePostgres(), probeRedis()]);
    servicesReady = pgOk && redisOk;

    if (!servicesReady) {
      console.warn(
        `[integration] Skipping concurrency integration suite (postgres=${pgOk}, redis=${redisOk}). Start Postgres and Redis to execute these tests.`,
      );
      return;
    }

    app = createApp();
  });

  afterAll(async () => {
    if (servicesReady) {
      await Promise.all([closePool(), closeRedis()]);
    }
  });

  beforeEach((ctx) => {
    if (!servicesReady) {
      ctx.skip();
    }
  });

  it('Scenario 1: Zero Double-Assignment across 20 parallel rider accepts', async () => {
    const { riders, restaurants, customers } = await seedActors({
      riders: 20,
      restaurants: 1,
      customers: 1,
    });
    const restaurant = restaurants[0];
    const customer = customers[0];

    const orderId = await createAndPrepareReadyOrder({
      customerToken: customer.token,
      restaurantId: restaurant.id,
      restaurantToken: restaurant.token,
    });

    const offerPairs = await Promise.all(
      riders.map(async (rider) => ({
        rider,
        offerId: await insertOffer({ orderId, riderId: rider.id }),
      })),
    );

    const responses = await Promise.all(
      offerPairs.map(({ rider, offerId }) =>
        request(app)
          .post(`/api/riders/${rider.id}/offers/${offerId}/accept`)
          .set('Authorization', `Bearer ${rider.token}`),
      ),
    );

    const winners = responses.filter((r) => r.status === 200);
    const conflicts = responses.filter((r) => r.status === 409);

    expect(winners).toHaveLength(1);
    expect(conflicts).toHaveLength(19);

    const dbOrder = await query('SELECT rider_id FROM orders WHERE id = $1', [
      orderId,
    ]);
    expect(dbOrder.rows[0].rider_id).toBe(winners[0].body.rider_id);
  });

  it('Scenario 2: Rider Capacity Guard enforces max 2 active orders under 10 parallel accepts', async () => {
    const { riders, restaurants, customers } = await seedActors({
      riders: 1,
      restaurants: 1,
      customers: 1,
      riderCapacity: 2,
    });
    const rider = riders[0];
    const restaurant = restaurants[0];
    const customer = customers[0];

    const orderIds = [];
    for (let i = 0; i < 10; i += 1) {
      const orderId = await createAndPrepareReadyOrder({
        customerToken: customer.token,
        restaurantId: restaurant.id,
        restaurantToken: restaurant.token,
      });
      orderIds.push(orderId);
    }

    const offerIds = await Promise.all(
      orderIds.map((orderId) => insertOffer({ orderId, riderId: rider.id })),
    );

    const responses = await Promise.all(
      offerIds.map((offerId) =>
        request(app)
          .post(`/api/riders/${rider.id}/offers/${offerId}/accept`)
          .set('Authorization', `Bearer ${rider.token}`),
      ),
    );

    const accepted = responses.filter((r) => r.status === 200);
    const rejected = responses.filter(
      (r) => r.status === 409 && r.body?.error?.code === 'RIDER_AT_CAPACITY',
    );

    expect(accepted).toHaveLength(2);
    expect(rejected).toHaveLength(8);

    const dbRider = await query(
      'SELECT active_orders FROM riders WHERE id = $1',
      [rider.id],
    );
    expect(dbRider.rows[0].active_orders).toBe(2);
  });

  it('Scenario 3: Post-30s Late Accept Rejection returns 409 OFFER_EXPIRED', async () => {
    const { riders, restaurants, customers } = await seedActors({
      riders: 1,
      restaurants: 1,
      customers: 1,
    });
    const rider = riders[0];
    const restaurant = restaurants[0];
    const customer = customers[0];

    const orderId = await createAndPrepareReadyOrder({
      customerToken: customer.token,
      restaurantId: restaurant.id,
      restaurantToken: restaurant.token,
    });

    const expiredOfferId = await insertOffer({
      orderId,
      riderId: rider.id,
      expiresInSql: "- interval '2 seconds'",
    });

    const res = await request(app)
      .post(`/api/riders/${rider.id}/offers/${expiredOfferId}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('OFFER_EXPIRED');
  });

  it('Scenario 4: Forged, stale, and replayed webhook handling', async () => {
    const { restaurants, customers } = await seedActors({
      riders: 0,
      restaurants: 1,
      customers: 1,
    });
    const createRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customers[0].token}`)
      .set('Idempotency-Key', `wh-${crypto.randomUUID()}`)
      .send({
        restaurant_id: restaurants[0].id,
        items: [{ name: 'Biryani', qty: 1, price: 320 }],
        dropoff: { lat: 28.62, lng: 77.21 },
      });
    expect(createRes.status).toBe(201);
    const orderId = createRes.body.id;

    // Forged signature -> 401
    const forged = buildSignedWebhook({
      id: `evt-forged-${crypto.randomUUID()}`,
      orderId,
      amount: 320,
      secret: 'wrong_secret',
    });
    const forgedRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', forged.header)
      .send(forged.rawBody);
    expect(forgedRes.status).toBe(401);

    // Stale timestamp (> 5 min) -> 401
    const staleTs = Math.floor(Date.now() / 1000) - 360;
    const stale = buildSignedWebhook({
      id: `evt-stale-${crypto.randomUUID()}`,
      orderId,
      amount: 320,
      ts: staleTs,
    });
    const staleRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', stale.header)
      .send(stale.rawBody);
    expect(staleRes.status).toBe(401);

    // Valid signed payment.succeeded -> 200 duplicate: false
    const valid = buildSignedWebhook({
      id: `evt-valid-${crypto.randomUUID()}`,
      orderId,
      amount: 320,
    });
    const firstRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', valid.header)
      .send(valid.rawBody);
    expect(firstRes.status).toBe(200);
    expect(firstRes.body.duplicate).toBe(false);

    // Exact replay -> 200 duplicate: true
    const replayRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', valid.header)
      .send(valid.rawBody);
    expect(replayRes.status).toBe(200);
    expect(replayRes.body.duplicate).toBe(true);
  });

  it('Scenario 5: Idempotent Order Creation replays original ID and rejects conflicts', async () => {
    const { restaurants, customers } = await seedActors({
      riders: 0,
      restaurants: 1,
      customers: 1,
    });
    const token = customers[0].token;
    const restaurantId = restaurants[0].id;
    const key = `k1-${crypto.randomUUID()}`;

    const payload = {
      restaurant_id: restaurantId,
      items: [{ name: 'Dosa', qty: 2, price: 150 }],
      dropoff: { lat: 28.615, lng: 77.205 },
    };

    const firstRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', key)
      .send(payload);
    expect(firstRes.status).toBe(201);

    // Replay same key + same payload -> returns original order ID
    const replayRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', key)
      .send(payload);
    expect(replayRes.body.id).toBe(firstRes.body.id);

    // Same key + different payload -> 409 IDEMPOTENCY_CONFLICT
    const conflictRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', key)
      .send({
        ...payload,
        items: [{ name: 'Idli', qty: 1, price: 80 }],
      });
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});
