import crypto from 'node:crypto';

let dispatchHook = async (_order) => {
  // Placeholder stub: Step 8 replaces this with BullMQ `dispatch_order` enqueue.
};

export function setDispatchHook(fn) {
  dispatchHook = typeof fn === 'function' ? fn : async () => {};
}

export function enqueueDispatchHook(order) {
  return dispatchHook(order);
}

export function formatOrderResponse(row) {
  if (!row) return null;

  return {
    id: row.id,
    status: row.status,
    total: Number(row.total),
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id ?? null,
    payment_status: row.payment_status,
    items: Array.isArray(row.items) ? row.items : [],
    dropoff_lat: row.dropoff_lat != null ? Number(row.dropoff_lat) : null,
    dropoff_lng: row.dropoff_lng != null ? Number(row.dropoff_lng) : null,
    eta_seconds: row.eta_seconds != null ? Number(row.eta_seconds) : null,
    batched_order_ids: Array.isArray(row.batched_order_ids)
      ? row.batched_order_ids
      : [],
    stop_sequence: row.stop_sequence != null ? Number(row.stop_sequence) : 1,
    surge_multiplier:
      row.surge_multiplier != null ? Number(row.surge_multiplier) : 1,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function recordOrderEvent(
  client,
  {
    orderId,
    eventType,
    actorId = null,
    actorRole = null,
    fromStatus = null,
    toStatus = null,
    payload = {},
  },
) {
  const result = await client.query(
    `INSERT INTO order_events
       (order_id, event_type, actor_id, actor_role, from_status, to_status, payload)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
     RETURNING *`,
    [
      orderId,
      eventType,
      actorId,
      actorRole,
      fromStatus,
      toStatus,
      JSON.stringify(payload ?? {}),
    ],
  );

  return result.rows[0];
}

function canonicalize(value) {
  if (value === null || value === undefined) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      const prop = value[key];
      if (prop !== undefined) {
        sorted[key] = canonicalize(prop);
      }
    }
    return sorted;
  }
  return value;
}

export function hashRequestPayload(payload) {
  const canonicalJson = JSON.stringify(canonicalize(payload));
  return crypto.createHash('sha256').update(canonicalJson).digest('hex');
}
