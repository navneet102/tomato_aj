import { getRedisClient } from '../redis/client.js';
import {
  DEFAULT_SPEED_KMH,
  clampSpeedKmh,
  computeEwmaSpeedKmh,
  haversineKm,
} from '../utils/geo.js';

export const RIDERS_GEO_KEY = 'riders:geo';
export const RIDERS_LAST_SEEN_KEY = 'riders:last_seen';
export const OFFLINE_THRESHOLD_SECONDS = 60;
const RIDER_META_TTL_SECONDS = 3600;

let sweeperTimer = null;

export function riderMetaKey(riderId) {
  return `rider:meta:${riderId}`;
}

export function riderActiveOrdersKey(riderId) {
  return `rider:active_orders:${riderId}`;
}

export function orderTrackChannel(orderId) {
  return `order:track:${orderId}`;
}

export async function recordRiderLocation({ riderId, lat, lng, timestampSec }) {
  const redis = getRedisClient();
  const ts = Number.isFinite(timestampSec)
    ? Math.floor(timestampSec)
    : Math.floor(Date.now() / 1000);

  const metaKey = riderMetaKey(riderId);
  const activeOrdersKey = riderActiveOrdersKey(riderId);

  const [prevMeta, activeOrderIds] = await Promise.all([
    redis.hmget(metaKey, 'lat', 'lng', 'ts', 'ewma_speed_kmh'),
    redis.smembers(activeOrdersKey),
  ]);

  const [prevLatStr, prevLngStr, prevTsStr, prevEwmaStr] = prevMeta ?? [];
  const prevLat = Number.parseFloat(prevLatStr);
  const prevLng = Number.parseFloat(prevLngStr);
  const prevTs = Number.parseFloat(prevTsStr);
  const prevEwmaRaw = Number.parseFloat(prevEwmaStr);
  const prevEwma = Number.isFinite(prevEwmaRaw)
    ? clampSpeedKmh(prevEwmaRaw)
    : DEFAULT_SPEED_KMH;

  let ewmaSpeedKmh = prevEwma;
  if (
    Number.isFinite(prevLat) &&
    Number.isFinite(prevLng) &&
    Number.isFinite(prevTs)
  ) {
    const deltaTimeSec = ts - prevTs;
    if (deltaTimeSec >= 1) {
      const distKm = haversineKm(prevLat, prevLng, lat, lng);
      if (distKm > 0) {
        const instantSpeedKmh = distKm / (deltaTimeSec / 3600);
        ewmaSpeedKmh = computeEwmaSpeedKmh(prevEwma, instantSpeedKmh);
      }
    }
  }

  ewmaSpeedKmh = Number(ewmaSpeedKmh.toFixed(2));

  const pipeline = redis.pipeline();
  pipeline.geoadd(RIDERS_GEO_KEY, lng, lat, riderId);
  pipeline.zadd(RIDERS_LAST_SEEN_KEY, ts, riderId);
  pipeline.hset(metaKey, {
    lat: String(lat),
    lng: String(lng),
    ts: String(ts),
    ewma_speed_kmh: String(ewmaSpeedKmh),
  });
  pipeline.expire(metaKey, RIDER_META_TTL_SECONDS);

  for (const orderId of activeOrderIds) {
    const payload = JSON.stringify({
      type: 'location',
      order_id: orderId,
      rider_id: riderId,
      lat,
      lng,
      speed_kmh: ewmaSpeedKmh,
      ts,
    });
    pipeline.publish(orderTrackChannel(orderId), payload);
  }

  await pipeline.exec();

  return {
    rider_id: riderId,
    lat,
    lng,
    ts,
    ewma_speed_kmh: ewmaSpeedKmh,
    published_orders: activeOrderIds.length,
  };
}

export async function getOnlineRiderCandidates({ lat, lng, radiusKm }) {
  const redis = getRedisClient();
  const rawResults = await redis.geosearch(
    RIDERS_GEO_KEY,
    'FROMLONLAT',
    lng,
    lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'WITHDIST',
    'WITHCOORD',
  );

  if (!rawResults || rawResults.length === 0) {
    return [];
  }

  const parsed = rawResults.map(([riderId, distStr, coord]) => ({
    rider_id: riderId,
    distance_km: Number.parseFloat(distStr),
    lng: Number.parseFloat(coord[0]),
    lat: Number.parseFloat(coord[1]),
  }));

  const scorePipeline = redis.pipeline();
  for (const candidate of parsed) {
    scorePipeline.zscore(RIDERS_LAST_SEEN_KEY, candidate.rider_id);
  }
  const scoreResults = await scorePipeline.exec();

  const cutoff = Math.floor(Date.now() / 1000) - OFFLINE_THRESHOLD_SECONDS;
  const online = [];

  for (let i = 0; i < parsed.length; i += 1) {
    const [err, scoreStr] = scoreResults[i] ?? [];
    if (err || scoreStr == null) continue;
    const lastSeen = Number.parseFloat(scoreStr);
    if (Number.isFinite(lastSeen) && lastSeen > cutoff) {
      online.push({
        ...parsed[i],
        last_seen: lastSeen,
      });
    }
  }

  return online;
}

export async function sweepOfflineRiders({ nowSec } = {}) {
  const redis = getRedisClient();
  const now = Number.isFinite(nowSec)
    ? nowSec
    : Math.floor(Date.now() / 1000);
  const cutoff = now - OFFLINE_THRESHOLD_SECONDS;

  const staleMembers = await redis.zrangebyscore(
    RIDERS_LAST_SEEN_KEY,
    '-inf',
    cutoff,
  );

  if (!staleMembers || staleMembers.length === 0) {
    return 0;
  }

  const pipeline = redis.pipeline();
  pipeline.zrem(RIDERS_GEO_KEY, ...staleMembers);
  pipeline.zrem(RIDERS_LAST_SEEN_KEY, ...staleMembers);
  await pipeline.exec();

  return staleMembers.length;
}

export function startOfflineSweeper({ intervalMs = 5000 } = {}) {
  if (sweeperTimer) {
    return sweeperTimer;
  }

  sweeperTimer = setInterval(() => {
    sweepOfflineRiders().catch((err) => {
      console.warn('[locationService] offline sweep failed:', err.message);
    });
  }, intervalMs);

  sweeperTimer.unref();
  return sweeperTimer;
}

export function stopOfflineSweeper() {
  if (sweeperTimer) {
    clearInterval(sweeperTimer);
    sweeperTimer = null;
  }
}
