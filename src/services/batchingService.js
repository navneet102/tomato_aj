import { haversineKm } from '../utils/geo.js';

export const MAX_DETOUR_KM = 1.5;
export const MAX_BATCH_SIZE = 2;

function getCoords(entity, latKey, lngKey) {
  return {
    lat: Number(entity[latKey]),
    lng: Number(entity[lngKey]),
  };
}

function segmentKm(a, b) {
  return haversineKm(a.lat, a.lng, b.lat, b.lng);
}

function sumRouteKm(points) {
  let total = 0;
  for (let i = 0; i < points.length - 1; i += 1) {
    total += segmentKm(points[i], points[i + 1]);
  }
  return total;
}

export function computeBatchDetourKm({
  riderCoords,
  existingOrder,
  candidateOrder,
}) {
  const rider = {
    lat: Number(riderCoords.lat),
    lng: Number(riderCoords.lng),
  };
  const exPickup = getCoords(existingOrder, 'restaurant_lat', 'restaurant_lng');
  const exDrop = getCoords(existingOrder, 'dropoff_lat', 'dropoff_lng');
  const candPickup = getCoords(
    candidateOrder,
    'restaurant_lat',
    'restaurant_lng',
  );
  const candDrop = getCoords(candidateOrder, 'dropoff_lat', 'dropoff_lng');

  const candidateSoloKm = segmentKm(candPickup, candDrop);
  const existingIsPickedUp = existingOrder.status === 'PICKED_UP';

  const baselineExistingKm = existingIsPickedUp
    ? segmentKm(rider, exDrop)
    : sumRouteKm([rider, exPickup, exDrop]);

  const candidateRoutes = existingIsPickedUp
    ? [
        {
          route_plan: ['drop_existing', 'pickup_candidate', 'drop_candidate'],
          distance: sumRouteKm([rider, exDrop, candPickup, candDrop]),
        },
        {
          route_plan: ['pickup_candidate', 'drop_existing', 'drop_candidate'],
          distance: sumRouteKm([rider, candPickup, exDrop, candDrop]),
        },
        {
          route_plan: ['pickup_candidate', 'drop_candidate', 'drop_existing'],
          distance: sumRouteKm([rider, candPickup, candDrop, exDrop]),
        },
      ]
    : [
        {
          route_plan: [
            'pickup_existing',
            'pickup_candidate',
            'drop_existing',
            'drop_candidate',
          ],
          distance: sumRouteKm([rider, exPickup, candPickup, exDrop, candDrop]),
        },
        {
          route_plan: [
            'pickup_existing',
            'pickup_candidate',
            'drop_candidate',
            'drop_existing',
          ],
          distance: sumRouteKm([rider, exPickup, candPickup, candDrop, exDrop]),
        },
        {
          route_plan: [
            'pickup_candidate',
            'pickup_existing',
            'drop_existing',
            'drop_candidate',
          ],
          distance: sumRouteKm([rider, candPickup, exPickup, exDrop, candDrop]),
        },
        {
          route_plan: [
            'pickup_candidate',
            'pickup_existing',
            'drop_candidate',
            'drop_existing',
          ],
          distance: sumRouteKm([rider, candPickup, exPickup, candDrop, exDrop]),
        },
      ];

  let best = candidateRoutes[0];
  for (let i = 1; i < candidateRoutes.length; i += 1) {
    if (candidateRoutes[i].distance < best.distance) {
      best = candidateRoutes[i];
    }
  }

  const rawDetourKm = Math.max(
    0,
    best.distance - (baselineExistingKm + candidateSoloKm),
  );
  const detourKm = Number(rawDetourKm.toFixed(3));

  return {
    detour_km: detourKm,
    eligible: detourKm < MAX_DETOUR_KM,
    stop_sequence_existing: 1,
    stop_sequence_candidate: 2,
    route_plan: best.route_plan,
  };
}

export function scoreDispatchCandidate({
  candidate,
  riderMeta,
  activeOrders = [],
  newOrder,
  preferBatching = false,
}) {
  const capacity = Number(riderMeta?.capacity ?? MAX_BATCH_SIZE);
  const activeCount = Array.isArray(activeOrders) ? activeOrders.length : 0;

  if (activeCount === 0) {
    return {
      eligible: true,
      is_batch: false,
      detour_km: 0,
      batched_with_order_id: null,
      score: Number(candidate.distance_km),
    };
  }

  if (activeCount >= 1 && activeCount < capacity && activeCount < MAX_BATCH_SIZE) {
    const existingOrder = activeOrders[0];
    const detour = computeBatchDetourKm({
      riderCoords: {
        lat: Number(candidate.lat),
        lng: Number(candidate.lng),
      },
      existingOrder,
      candidateOrder: newOrder,
    });

    if (detour.eligible) {
      return {
        eligible: true,
        is_batch: true,
        detour_km: detour.detour_km,
        batched_with_order_id: existingOrder.id,
        route_plan: detour.route_plan,
        stop_sequence_existing: detour.stop_sequence_existing,
        stop_sequence_candidate: detour.stop_sequence_candidate,
        score: preferBatching
          ? detour.detour_km * 0.5
          : detour.detour_km + 0.25,
      };
    }

    return {
      eligible: false,
      is_batch: true,
      detour_km: detour.detour_km,
      batched_with_order_id: existingOrder.id,
      reason: 'DETOUR_EXCEEDS_LIMIT',
    };
  }

  return {
    eligible: false,
    is_batch: false,
    detour_km: null,
    reason: 'CAPACITY_OR_BATCH_LIMIT',
  };
}
