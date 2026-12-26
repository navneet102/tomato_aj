import crypto from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import { query, withTransaction } from '../db/index.js';
import { createBullMQConnection } from '../redis/client.js';
import { scoreDispatchCandidate } from './batchingService.js';
import { getOnlineRiderCandidates } from './locationService.js';
import { recordOrderEvent, setDispatchHook } from './orderService.js';
import { getZoneSurgeStatus, recordZoneOrderDemand } from './surgeService.js';

export const DISPATCH_QUEUE_NAME = 'dispatch';
export const OFFER_TTL_MS = 30000;
export const RADIUS_STEPS_KM = [2, 5, 10];
const NO_RIDER_BACKOFF_MS = 2000;

let dispatchQueue = null;
let queueConnection = null;
let dispatchWorker = null;
let workerConnection = null;

export function getNextRadiusKm(currentRadiusKm) {
  const current = Number(currentRadiusKm);
  for (const step of RADIUS_STEPS_KM) {
    if (Number.isFinite(current) && step > current) {
      return step;
    }
  }
  return RADIUS_STEPS_KM[RADIUS_STEPS_KM.length - 1];
}

export function getDispatchQueue() {
  if (!dispatchQueue) {
    queueConnection = createBullMQConnection();
    dispatchQueue = new Queue(DISPATCH_QUEUE_NAME, {
      connection: queueConnection,
    });
  }
  return dispatchQueue;
}

export async function enqueueDispatchOrder(
  orderId,
  { radiusKm, delayMs } = {},
) {
  const queue = getDispatchQueue();
  const options = {};
  if (Number.isFinite(delayMs) && delayMs > 0) {
    options.delay = delayMs;
  }

  return queue.add('dispatch_order', { orderId, radiusKm }, options);
}

export async function enqueueExpireOffer(
  offerId,
  { delayMs = OFFER_TTL_MS } = {},
) {
  const queue = getDispatchQueue();
  return queue.add(
    'expire_offer',
    { offerId },
    {
      delay: delayMs,
      jobId: `expire-${offerId}`,
    },
  );
}

export async function processDispatchOrder({
  orderId,
  radiusKm,
  preferBatching = false,
}) {
  const orderResult = await query(
    `SELECT o.*, r.lat AS restaurant_lat, r.lng AS restaurant_lng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId],
  );

  if (orderResult.rowCount === 0) {
    return { skipped: true, reason: 'ORDER_NOT_FOUND' };
  }

  const order = orderResult.rows[0];
  if (order.status !== 'READY' || order.rider_id !== null) {
    return { skipped: true, reason: 'ORDER_NOT_DISPATCHABLE' };
  }

  const baseRadius = Number(
    radiusKm ?? order.dispatch_radius_km ?? RADIUS_STEPS_KM[0],
  );
  const zoneSurge = await getZoneSurgeStatus(
    Number(order.restaurant_lat),
    Number(order.restaurant_lng),
  );
  const effectiveRadius = zoneSurge.surge_active
    ? Math.max(baseRadius, zoneSurge.initial_radius_km)
    : baseRadius;
  const effectivePreferBatching = Boolean(
    preferBatching || zoneSurge.prefer_batching,
  );
  const storedSurgeMultiplier = Number(order.surge_multiplier ?? 1);
  const effectiveSurgeMultiplier = zoneSurge.surge_active
    ? Math.max(storedSurgeMultiplier, zoneSurge.surge_multiplier)
    : storedSurgeMultiplier;

  const onlineCandidates = await getOnlineRiderCandidates({
    lat: Number(order.restaurant_lat),
    lng: Number(order.restaurant_lng),
    radiusKm: effectiveRadius,
  });

  const triedSet = new Set(Array.isArray(order.tried_riders) ? order.tried_riders : []);
  const untriedCandidates = onlineCandidates.filter(
    (c) => !triedSet.has(c.rider_id),
  );

  let selectedCandidate = null;
  let selectedScore = null;

  if (untriedCandidates.length > 0) {
    const candidateIds = untriedCandidates.map((c) => c.rider_id);
    const eligibleResult = await query(
      `SELECT r.id, r.capacity, r.active_orders
       FROM riders r
       WHERE r.id = ANY($1::uuid[])
         AND r.is_available = TRUE
         AND r.active_orders < r.capacity
         AND NOT EXISTS (
           SELECT 1 FROM offers ofr
           WHERE ofr.order_id = $2
             AND ofr.rider_id = r.id
             AND ofr.status = 'PENDING'
         )`,
      [candidateIds, orderId],
    );

    const riderMetaMap = new Map(
      eligibleResult.rows.map((row) => [row.id, row]),
    );
    const eligibleCandidates = untriedCandidates.filter((c) =>
      riderMetaMap.has(c.rider_id),
    );

    if (eligibleCandidates.length > 0) {
      const eligibleIdsArray = eligibleCandidates.map((c) => c.rider_id);
      const activeOrdersResult = await query(
        `SELECT o.id, o.rider_id, o.status, o.dropoff_lat, o.dropoff_lng,
                r.lat AS restaurant_lat, r.lng AS restaurant_lng, o.created_at
         FROM orders o
         JOIN restaurants r ON r.id = o.restaurant_id
         WHERE o.rider_id = ANY($1::uuid[])
           AND o.status IN ('READY', 'PICKED_UP')
         ORDER BY o.created_at ASC`,
        [eligibleIdsArray],
      );

      const activeOrdersByRider = new Map();
      for (const activeOrder of activeOrdersResult.rows) {
        if (!activeOrdersByRider.has(activeOrder.rider_id)) {
          activeOrdersByRider.set(activeOrder.rider_id, []);
        }
        activeOrdersByRider.get(activeOrder.rider_id).push(activeOrder);
      }

      const scored = [];
      for (const candidate of eligibleCandidates) {
        const result = scoreDispatchCandidate({
          candidate,
          riderMeta: riderMetaMap.get(candidate.rider_id),
          activeOrders: activeOrdersByRider.get(candidate.rider_id) ?? [],
          newOrder: order,
          preferBatching: effectivePreferBatching,
        });
        if (result.eligible) {
          scored.push({ candidate, result });
        }
      }

      if (scored.length > 0) {
        scored.sort((a, b) => {
          if (a.result.score !== b.result.score) {
            return a.result.score - b.result.score;
          }
          return a.candidate.distance_km - b.candidate.distance_km;
        });
        selectedCandidate = scored[0].candidate;
        selectedScore = scored[0].result;
      }
    }
  }

  if (!selectedCandidate) {
    const maxRadius = RADIUS_STEPS_KM[RADIUS_STEPS_KM.length - 1];
    const nextRadius = getNextRadiusKm(effectiveRadius);

    await withTransaction(async (client) => {
      if (effectiveRadius < maxRadius) {
        await client.query(
          `UPDATE orders
           SET dispatch_radius_km = $1,
               updated_at = NOW()
           WHERE id = $2`,
          [nextRadius, orderId],
        );
      }

      await recordOrderEvent(client, {
        orderId,
        eventType: 'DISPATCH_NO_RIDER',
        payload: {
          radius_km: effectiveRadius,
          next_radius_km: nextRadius,
        },
      });
    });

    if (effectiveRadius < maxRadius) {
      await enqueueDispatchOrder(orderId, {
        radiusKm: nextRadius,
        delayMs: NO_RIDER_BACKOFF_MS,
      });
    }

    return { offered: false, next_radius_km: nextRadius };
  }

  const offerId = crypto.randomUUID();
  const offerDetourKm = Number(selectedScore?.detour_km ?? 0);
  const isBatchOffer = Boolean(selectedScore?.is_batch);

  const createdOffer = await withTransaction(async (client) => {
    const inserted = await client.query(
      `INSERT INTO offers (id, order_id, rider_id, status, expires_at, detour_km)
       VALUES ($1, $2, $3, 'PENDING', NOW() + interval '30 seconds', $4)
       ON CONFLICT (order_id, rider_id) WHERE status = 'PENDING' DO NOTHING
       RETURNING *`,
      [offerId, orderId, selectedCandidate.rider_id, offerDetourKm],
    );

    if (inserted.rowCount === 0) {
      return null;
    }

    if (
      zoneSurge.surge_active &&
      effectiveSurgeMultiplier > storedSurgeMultiplier
    ) {
      await client.query(
        `UPDATE orders
         SET surge_multiplier = $1,
             updated_at = NOW()
         WHERE id = $2`,
        [effectiveSurgeMultiplier, orderId],
      );
    }

    const offer = inserted.rows[0];
    await recordOrderEvent(client, {
      orderId,
      eventType: 'OFFER_CREATED',
      payload: {
        offer_id: offer.id,
        rider_id: selectedCandidate.rider_id,
        radius_km: effectiveRadius,
        is_batch: isBatchOffer,
        detour_km: offerDetourKm,
        surge_active: zoneSurge.surge_active,
        surge_multiplier: effectiveSurgeMultiplier,
        zone_id: zoneSurge.zone_id,
      },
    });

    return offer;
  });

  if (!createdOffer) {
    return { offered: false, duplicate: true };
  }

  await enqueueExpireOffer(createdOffer.id, { delayMs: OFFER_TTL_MS });

  return {
    offered: true,
    offer_id: createdOffer.id,
    rider_id: selectedCandidate.rider_id,
    is_batch: isBatchOffer,
    detour_km: offerDetourKm,
  };
}

export async function processExpireOffer({ offerId }) {
  const outcome = await withTransaction(async (client) => {
    const offerResult = await client.query(
      'SELECT * FROM offers WHERE id = $1 FOR UPDATE',
      [offerId],
    );

    if (offerResult.rowCount === 0) {
      return { skipped: true, reason: 'OFFER_NOT_FOUND' };
    }

    const offer = offerResult.rows[0];
    if (offer.status !== 'PENDING') {
      return { skipped: true, reason: 'OFFER_NOT_PENDING' };
    }

    await client.query(
      `UPDATE offers
       SET status = 'EXPIRED',
           responded_at = NOW()
       WHERE id = $1`,
      [offerId],
    );

    const orderResult = await client.query(
      'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
      [offer.order_id],
    );

    if (orderResult.rowCount === 0) {
      return { skipped: true, reason: 'ORDER_NOT_FOUND' };
    }

    const order = orderResult.rows[0];
    const nextRadiusKm = getNextRadiusKm(order.dispatch_radius_km);

    await client.query(
      `UPDATE orders
       SET tried_riders = CASE
             WHEN $1::uuid = ANY(tried_riders) THEN tried_riders
             ELSE array_append(tried_riders, $1::uuid)
           END,
           dispatch_radius_km = $2,
           updated_at = NOW()
       WHERE id = $3`,
      [offer.rider_id, nextRadiusKm, order.id],
    );

    await recordOrderEvent(client, {
      orderId: order.id,
      eventType: 'OFFER_EXPIRED',
      payload: {
        offer_id: offer.id,
        rider_id: offer.rider_id,
        next_radius_km: nextRadiusKm,
      },
    });

    return {
      skipped: false,
      expired: true,
      order_id: order.id,
      should_redispatch: order.status === 'READY' && order.rider_id === null,
      next_radius_km: nextRadiusKm,
    };
  });

  if (outcome.should_redispatch) {
    await enqueueDispatchOrder(outcome.order_id, {
      radiusKm: outcome.next_radius_km,
    });
  }

  return outcome;
}

export function registerDispatchHook() {
  setDispatchHook(async (order) => {
    try {
      let lat = order.restaurant_lat;
      let lng = order.restaurant_lng;
      if (lat == null || lng == null) {
        const restResult = await query(
          'SELECT lat, lng FROM restaurants WHERE id = $1',
          [order.restaurant_id],
        );
        if (restResult.rowCount > 0) {
          lat = restResult.rows[0].lat;
          lng = restResult.rows[0].lng;
        }
      }
      if (lat != null && lng != null) {
        await recordZoneOrderDemand(lat, lng, 1);
      }
    } catch (err) {
      console.warn(
        `[dispatchQueue] best-effort surge demand increment failed for order ${order.id}: ${err.message}`,
      );
    }

    return enqueueDispatchOrder(order.id, {
      radiusKm: order.dispatch_radius_km,
    });
  });
}

registerDispatchHook();

export function startDispatchWorker() {
  if (dispatchWorker) {
    return dispatchWorker;
  }

  workerConnection = createBullMQConnection();
  dispatchWorker = new Worker(
    DISPATCH_QUEUE_NAME,
    async (job) => {
      if (job.name === 'dispatch_order') {
        return processDispatchOrder(job.data);
      }
      if (job.name === 'expire_offer') {
        return processExpireOffer(job.data);
      }
      return { skipped: true, reason: 'UNKNOWN_JOB' };
    },
    { connection: workerConnection },
  );

  dispatchWorker.on('failed', (job, err) => {
    console.warn(
      `[dispatchQueue] job ${job?.name ?? 'unknown'} (${job?.id ?? '?'}) failed: ${err.message}`,
    );
  });

  return dispatchWorker;
}

async function safeQuitRedis(client) {
  if (!client) return;
  try {
    if (client.status !== 'end' && client.status !== 'close') {
      await client.quit();
    }
  } catch {
    try {
      client.disconnect();
    } catch {
      // Ignore disconnect errors during shutdown
    }
  }
}

export async function closeDispatch() {
  const worker = dispatchWorker;
  const queue = dispatchQueue;
  const wConn = workerConnection;
  const qConn = queueConnection;

  dispatchWorker = null;
  dispatchQueue = null;
  workerConnection = null;
  queueConnection = null;

  await Promise.allSettled([
    worker ? worker.close() : Promise.resolve(),
    queue ? queue.close() : Promise.resolve(),
  ]);

  await Promise.allSettled([safeQuitRedis(wConn), safeQuitRedis(qConn)]);
}
