export const DELAY_REASONS = Object.freeze({
  KITCHEN_DELAY: 'KITCHEN_DELAY',
  DISPATCH_DELAY: 'DISPATCH_DELAY',
  RIDER_TRANSIT_DELAY: 'RIDER_TRANSIT_DELAY',
  PAYMENT_PENDING: 'PAYMENT_PENDING',
  ON_TIME: 'ON_TIME',
});

export const KITCHEN_DELAY_THRESHOLD_SECONDS = 20 * 60; // 1200s
export const DISPATCH_DELAY_THRESHOLD_SECONDS = 3 * 60; // 180s
export const RIDER_TRANSIT_DELAY_THRESHOLD_SECONDS = 25 * 60; // 1500s

function parseTimestampMs(value) {
  if (value == null) return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

function findMilestoneTimestampMs(order, events, targetStatus) {
  if (Array.isArray(events) && events.length > 0) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i];
      if (ev && ev.to_status === targetStatus) {
        const ms = parseTimestampMs(ev.created_at);
        if (ms !== null) {
          return ms;
        }
      }
    }
  }

  return (
    parseTimestampMs(order?.updated_at) ??
    parseTimestampMs(order?.created_at) ??
    null
  );
}

function computeElapsedSeconds(milestoneMs, nowMs) {
  if (milestoneMs === null || !Number.isFinite(nowMs)) {
    return 0;
  }
  return Math.max(0, Math.floor((nowMs - milestoneMs) / 1000));
}

export function classifyOrderDelay({
  order,
  events = [],
  etaSeconds = null,
  nowMs = Date.now(),
}) {
  if (!order) {
    const text = 'Order data is unavailable.';
    return {
      delay_reason: DELAY_REASONS.ON_TIME,
      elapsed_seconds: 0,
      threshold_seconds: null,
      explanation: text,
      summary: text,
    };
  }

  const status = order.status;
  const paymentStatus = order.payment_status;

  if (paymentStatus !== 'SUCCEEDED' && status === 'PLACED') {
    const milestoneMs = findMilestoneTimestampMs(order, events, 'PLACED');
    const elapsedSeconds = computeElapsedSeconds(milestoneMs, nowMs);
    const text = `Payment is currently ${paymentStatus ?? 'PENDING'} for order in PLACED status.`;
    return {
      delay_reason: DELAY_REASONS.PAYMENT_PENDING,
      elapsed_seconds: elapsedSeconds,
      threshold_seconds: null,
      explanation: text,
      summary: text,
    };
  }

  if (status === 'DELIVERED' || status === 'CANCELLED') {
    const text =
      status === 'DELIVERED'
        ? 'Order has already been delivered.'
        : 'Order has been cancelled.';
    return {
      delay_reason: DELAY_REASONS.ON_TIME,
      elapsed_seconds: 0,
      threshold_seconds: null,
      explanation: text,
      summary: text,
    };
  }

  const milestoneMs = findMilestoneTimestampMs(order, events, status);
  const elapsedSeconds = computeElapsedSeconds(milestoneMs, nowMs);

  if (status === 'ACCEPTED' && elapsedSeconds > KITCHEN_DELAY_THRESHOLD_SECONDS) {
    const text = `Order has been in ACCEPTED status for ${elapsedSeconds}s (threshold ${KITCHEN_DELAY_THRESHOLD_SECONDS}s), indicating a kitchen preparation delay.`;
    return {
      delay_reason: DELAY_REASONS.KITCHEN_DELAY,
      elapsed_seconds: elapsedSeconds,
      threshold_seconds: KITCHEN_DELAY_THRESHOLD_SECONDS,
      explanation: text,
      summary: text,
    };
  }

  if (
    status === 'READY' &&
    !order.rider_id &&
    elapsedSeconds > DISPATCH_DELAY_THRESHOLD_SECONDS
  ) {
    const text = `Order has been READY without an assigned rider for ${elapsedSeconds}s (threshold ${DISPATCH_DELAY_THRESHOLD_SECONDS}s), indicating a dispatch delay.`;
    return {
      delay_reason: DELAY_REASONS.DISPATCH_DELAY,
      elapsed_seconds: elapsedSeconds,
      threshold_seconds: DISPATCH_DELAY_THRESHOLD_SECONDS,
      explanation: text,
      summary: text,
    };
  }

  const numericEta =
    etaSeconds != null && Number.isFinite(Number(etaSeconds))
      ? Number(etaSeconds)
      : null;

  if (
    status === 'PICKED_UP' &&
    (elapsedSeconds > RIDER_TRANSIT_DELAY_THRESHOLD_SECONDS ||
      (numericEta !== null && numericEta > RIDER_TRANSIT_DELAY_THRESHOLD_SECONDS))
  ) {
    const text =
      numericEta !== null && numericEta > RIDER_TRANSIT_DELAY_THRESHOLD_SECONDS
        ? `Order is PICKED_UP with an estimated ETA of ${numericEta}s (threshold ${RIDER_TRANSIT_DELAY_THRESHOLD_SECONDS}s), indicating a rider transit delay.`
        : `Order has been in PICKED_UP status for ${elapsedSeconds}s (threshold ${RIDER_TRANSIT_DELAY_THRESHOLD_SECONDS}s), indicating a rider transit delay.`;
    return {
      delay_reason: DELAY_REASONS.RIDER_TRANSIT_DELAY,
      elapsed_seconds: elapsedSeconds,
      threshold_seconds: RIDER_TRANSIT_DELAY_THRESHOLD_SECONDS,
      explanation: text,
      summary: text,
    };
  }

  const thresholdMap = {
    ACCEPTED: KITCHEN_DELAY_THRESHOLD_SECONDS,
    READY: DISPATCH_DELAY_THRESHOLD_SECONDS,
    PICKED_UP: RIDER_TRANSIT_DELAY_THRESHOLD_SECONDS,
  };
  const thresholdSeconds = thresholdMap[status] ?? null;
  const text = `Order is currently ON_TIME in ${status} status (${elapsedSeconds}s elapsed).`;

  return {
    delay_reason: DELAY_REASONS.ON_TIME,
    elapsed_seconds: elapsedSeconds,
    threshold_seconds: thresholdSeconds,
    explanation: text,
    summary: text,
  };
}
