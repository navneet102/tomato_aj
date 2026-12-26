import { getRedisClient } from '../redis/client.js';
import { getOnlineRiderCandidates } from './locationService.js';

export const GRID_STEP_DEG = 0.01;
export const SURGE_RATIO_THRESHOLD = 1.5;
export const SURGE_ZONE_TTL_SEC = 600;
export const SURGE_ZONES_SET = 'surge:zones';

const ZONE_RIDER_SEARCH_RADIUS_KM = 1.5;
const NORMAL_INITIAL_RADIUS_KM = 2;
const SURGE_INITIAL_RADIUS_KM = 5;

function round2(value) {
  return Number(Number(value).toFixed(2));
}

export function surgeZoneKey(zoneId) {
  return `surge:zone:${zoneId}`;
}

export function getZoneId(lat, lng) {
  const latIdx = Math.floor(Number(lat) / GRID_STEP_DEG);
  const lngIdx = Math.floor(Number(lng) / GRID_STEP_DEG);
  return `${latIdx}_${lngIdx}`;
}

export function getZoneCenter(zoneId) {
  const [latIdxStr, lngIdxStr] = String(zoneId).split('_');
  const latIdx = Number.parseInt(latIdxStr, 10);
  const lngIdx = Number.parseInt(lngIdxStr, 10);
  if (!Number.isFinite(latIdx) || !Number.isFinite(lngIdx)) {
    throw new Error(`Invalid zoneId: ${zoneId}`);
  }
  return {
    lat: Number(((latIdx + 0.5) * GRID_STEP_DEG).toFixed(6)),
    lng: Number(((lngIdx + 0.5) * GRID_STEP_DEG).toFixed(6)),
  };
}

export function computeSurgeMultiplier(waitingOrders, availableRiders) {
  const waiting = Math.max(0, Number(waitingOrders) || 0);
  const riders = Math.max(0, Number(availableRiders) || 0);

  const demandRatio = riders > 0 ? waiting / riders : waiting > 0 ? waiting : 0;
  const roundedRatio = round2(demandRatio);

  if (demandRatio <= SURGE_RATIO_THRESHOLD) {
    return {
      demand_ratio: roundedRatio,
      surge_active: false,
      surge_multiplier: 1.0,
      initial_radius_km: NORMAL_INITIAL_RADIUS_KM,
      prefer_batching: false,
    };
  }

  const scaled = 1 + (demandRatio - SURGE_RATIO_THRESHOLD) * 0.25;
  const multiplier = Math.min(2.0, Math.max(1.25, round2(scaled)));

  return {
    demand_ratio: roundedRatio,
    surge_active: true,
    surge_multiplier: multiplier,
    initial_radius_km: SURGE_INITIAL_RADIUS_KM,
    prefer_batching: true,
  };
}

export async function recordZoneOrderDemand(lat, lng, delta = 1) {
  const numLat = Number(lat);
  const numLng = Number(lng);
  const numDelta = Number(delta);
  if (!Number.isFinite(numLat) || !Number.isFinite(numLng) || !Number.isFinite(numDelta)) {
    return null;
  }

  const zoneId = getZoneId(numLat, numLng);
  const key = surgeZoneKey(zoneId);

  try {
    const redis = getRedisClient();
    const newVal = await redis.hincrby(key, 'waiting_orders', Math.trunc(numDelta));
    if (newVal < 0) {
      await redis.hset(key, 'waiting_orders', '0');
    }
    await redis.sadd(SURGE_ZONES_SET, zoneId);
    await redis.expire(key, SURGE_ZONE_TTL_SEC);
    return {
      zone_id: zoneId,
      waiting_orders: Math.max(0, newVal),
    };
  } catch (err) {
    console.warn(
      `[surgeService] best-effort demand update failed for zone ${zoneId}: ${err.message}`,
    );
    return null;
  }
}

export async function getZoneSurgeStatus(
  lat,
  lng,
  { availableRidersOverride } = {},
) {
  const numLat = Number(lat);
  const numLng = Number(lng);
  const zoneId = getZoneId(numLat, numLng);
  const center = getZoneCenter(zoneId);

  let waitingOrders = 0;
  try {
    const redis = getRedisClient();
    const rawWaiting = await redis.hget(surgeZoneKey(zoneId), 'waiting_orders');
    const parsed = Number.parseInt(rawWaiting, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      waitingOrders = parsed;
    }
  } catch (err) {
    console.warn(
      `[surgeService] failed to read waiting_orders for zone ${zoneId}: ${err.message}`,
    );
  }

  let availableRiders = 0;
  if (Number.isFinite(availableRidersOverride)) {
    availableRiders = Math.max(0, Math.trunc(availableRidersOverride));
  } else {
    try {
      const candidates = await getOnlineRiderCandidates({
        lat: numLat,
        lng: numLng,
        radiusKm: ZONE_RIDER_SEARCH_RADIUS_KM,
      });
      availableRiders = candidates.length;
    } catch (err) {
      console.warn(
        `[surgeService] failed to count riders for zone ${zoneId}: ${err.message}`,
      );
    }
  }

  return {
    zone_id: zoneId,
    center,
    waiting_orders: waitingOrders,
    available_riders: availableRiders,
    ...computeSurgeMultiplier(waitingOrders, availableRiders),
  };
}

export async function getAllSurgeZones() {
  const redis = getRedisClient();
  const zoneIds = await redis.smembers(SURGE_ZONES_SET);
  const zones = [];
  const staleZoneIds = [];

  for (const zoneId of zoneIds) {
    let center;
    try {
      center = getZoneCenter(zoneId);
    } catch {
      staleZoneIds.push(zoneId);
      continue;
    }

    const rawHash = await redis.hgetall(surgeZoneKey(zoneId));
    if (!rawHash || Object.keys(rawHash).length === 0) {
      staleZoneIds.push(zoneId);
      continue;
    }

    const parsedWaiting = Number.parseInt(rawHash.waiting_orders, 10);
    const waitingOrders = Number.isFinite(parsedWaiting)
      ? Math.max(0, parsedWaiting)
      : 0;

    if (waitingOrders <= 0) {
      staleZoneIds.push(zoneId);
      continue;
    }

    let availableRiders = 0;
    try {
      const candidates = await getOnlineRiderCandidates({
        lat: center.lat,
        lng: center.lng,
        radiusKm: ZONE_RIDER_SEARCH_RADIUS_KM,
      });
      availableRiders = candidates.length;
    } catch (err) {
      console.warn(
        `[surgeService] failed to count riders for zone ${zoneId}: ${err.message}`,
      );
    }

    zones.push({
      zone_id: zoneId,
      center,
      waiting_orders: waitingOrders,
      available_riders: availableRiders,
      ...computeSurgeMultiplier(waitingOrders, availableRiders),
    });
  }

  if (staleZoneIds.length > 0) {
    try {
      await redis.srem(SURGE_ZONES_SET, ...staleZoneIds);
    } catch (err) {
      console.warn(
        `[surgeService] failed to prune stale zones: ${err.message}`,
      );
    }
  }

  zones.sort((a, b) => b.demand_ratio - a.demand_ratio);

  return {
    generated_at: new Date().toISOString(),
    threshold_ratio: SURGE_RATIO_THRESHOLD,
    zones,
  };
}
