const EARTH_RADIUS_KM = 6371;
export const MIN_SPEED_KMH = 10;
export const MAX_SPEED_KMH = 40;
export const DEFAULT_SPEED_KMH = 22;

function toRadians(degrees) {
  return (degrees * Math.PI) / 180;
}

export function haversineKm(lat1, lng1, lat2, lng2) {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const rLat1 = toRadians(lat1);
  const rLat2 = toRadians(lat2);

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);

  const a =
    sinDLat * sinDLat +
    Math.cos(rLat1) * Math.cos(rLat2) * sinDLng * sinDLng;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return EARTH_RADIUS_KM * c;
}

export function clampSpeedKmh(speedKmh) {
  if (!Number.isFinite(speedKmh)) {
    return DEFAULT_SPEED_KMH;
  }
  return Math.min(MAX_SPEED_KMH, Math.max(MIN_SPEED_KMH, speedKmh));
}

export function computeEwmaSpeedKmh(prevEwma, instantSpeedKmh, alpha = 0.3) {
  const hasPrev = Number.isFinite(prevEwma);
  const hasInstant = Number.isFinite(instantSpeedKmh);

  if (!hasPrev && !hasInstant) {
    return DEFAULT_SPEED_KMH;
  }
  if (!hasPrev) {
    return clampSpeedKmh(instantSpeedKmh);
  }
  if (!hasInstant) {
    return clampSpeedKmh(prevEwma);
  }

  const blended = alpha * instantSpeedKmh + (1 - alpha) * prevEwma;
  return clampSpeedKmh(blended);
}
