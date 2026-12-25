import { getRedisClient } from '../redis/client.js';
import {
  DEFAULT_SPEED_KMH,
  clampSpeedKmh,
  haversineKm,
} from '../utils/geo.js';
import { riderMetaKey } from './locationService.js';

export const URBAN_ROAD_FACTOR = 1.35;
export const PICKUP_BUFFER_SECONDS = 180;
export const DEFAULT_PREP_SECONDS = 600;
export { DEFAULT_SPEED_KMH };

function normalizeCoords(coords) {
  if (!coords) return null;
  const lat = Number(coords.lat);
  const lng = Number(coords.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return null;
  }
  return { lat, lng };
}

function legTravelSeconds(from, to, speedKmh) {
  if (!from || !to) return 0;
  const distKm = haversineKm(from.lat, from.lng, to.lat, to.lng) * URBAN_ROAD_FACTOR;
  return (distKm / speedKmh) * 3600;
}

export function calculateLegAwareEtaSeconds({
  status,
  riderCoords = null,
  restaurantCoords = null,
  dropoffCoords = null,
  speedKmh = DEFAULT_SPEED_KMH,
}) {
  if (status === 'DELIVERED') {
    return 0;
  }
  if (status === 'CANCELLED') {
    return null;
  }

  const speed = clampSpeedKmh(
    speedKmh == null || speedKmh === '' ? DEFAULT_SPEED_KMH : Number(speedKmh),
  );
  const rider = normalizeCoords(riderCoords);
  const restaurant = normalizeCoords(restaurantCoords);
  const dropoff = normalizeCoords(dropoffCoords);

  let seconds = 0;

  if (status === 'PICKED_UP') {
    if (rider && dropoff) {
      seconds = legTravelSeconds(rider, dropoff, speed);
    } else if (restaurant && dropoff) {
      seconds = legTravelSeconds(restaurant, dropoff, speed);
    } else {
      seconds = 0;
    }
  } else if (status === 'READY') {
    if (rider && restaurant && dropoff) {
      seconds =
        legTravelSeconds(rider, restaurant, speed) +
        PICKUP_BUFFER_SECONDS +
        legTravelSeconds(restaurant, dropoff, speed);
    } else {
      seconds =
        PICKUP_BUFFER_SECONDS + legTravelSeconds(restaurant, dropoff, speed);
    }
  } else {
    // PLACED, ACCEPTED, or any pre-ready status
    seconds =
      DEFAULT_PREP_SECONDS +
      PICKUP_BUFFER_SECONDS +
      legTravelSeconds(restaurant, dropoff, speed);
  }

  return Math.max(0, Math.round(seconds));
}

export async function getLiveRiderMeta(riderId) {
  if (!riderId) return null;

  try {
    const redis = getRedisClient();
    const raw = await redis.hgetall(riderMetaKey(riderId));
    if (!raw || Object.keys(raw).length === 0) {
      return null;
    }

    const lat = Number.parseFloat(raw.lat);
    const lng = Number.parseFloat(raw.lng);
    const ts = Number.parseFloat(raw.ts);
    const ewmaSpeed = Number.parseFloat(raw.ewma_speed_kmh);

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return null;
    }

    return {
      lat,
      lng,
      ts: Number.isFinite(ts) ? ts : null,
      ewma_speed_kmh: Number.isFinite(ewmaSpeed)
        ? clampSpeedKmh(ewmaSpeed)
        : DEFAULT_SPEED_KMH,
    };
  } catch {
    return null;
  }
}

export async function computeOrderEta(orderWithRestaurantCoords) {
  if (!orderWithRestaurantCoords) {
    return {
      eta_seconds: null,
      rider_location: null,
      speed_kmh: DEFAULT_SPEED_KMH,
    };
  }

  const meta = orderWithRestaurantCoords.rider_id
    ? await getLiveRiderMeta(orderWithRestaurantCoords.rider_id)
    : null;

  const riderCoords = meta ? { lat: meta.lat, lng: meta.lng } : null;
  const speedKmh = meta?.ewma_speed_kmh ?? DEFAULT_SPEED_KMH;

  const restaurantCoords =
    orderWithRestaurantCoords.restaurant_lat != null &&
    orderWithRestaurantCoords.restaurant_lng != null
      ? {
          lat: Number(orderWithRestaurantCoords.restaurant_lat),
          lng: Number(orderWithRestaurantCoords.restaurant_lng),
        }
      : null;

  const dropoffCoords =
    orderWithRestaurantCoords.dropoff_lat != null &&
    orderWithRestaurantCoords.dropoff_lng != null
      ? {
          lat: Number(orderWithRestaurantCoords.dropoff_lat),
          lng: Number(orderWithRestaurantCoords.dropoff_lng),
        }
      : null;

  const etaSeconds = calculateLegAwareEtaSeconds({
    status: orderWithRestaurantCoords.status,
    riderCoords,
    restaurantCoords,
    dropoffCoords,
    speedKmh,
  });

  return {
    eta_seconds: etaSeconds,
    rider_location: meta
      ? {
          lat: meta.lat,
          lng: meta.lng,
          ts: meta.ts,
        }
      : null,
    speed_kmh: speedKmh,
  };
}
