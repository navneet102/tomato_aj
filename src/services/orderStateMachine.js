import { AppError } from '../utils/errors.js';

export const ORDER_STATUSES = Object.freeze({
  PLACED: 'PLACED',
  ACCEPTED: 'ACCEPTED',
  READY: 'READY',
  PICKED_UP: 'PICKED_UP',
  DELIVERED: 'DELIVERED',
  CANCELLED: 'CANCELLED',
});

export const ORDER_STATUS_VALUES = Object.freeze(Object.values(ORDER_STATUSES));

export const ALLOWED_TRANSITIONS = Object.freeze({
  [ORDER_STATUSES.PLACED]: Object.freeze([
    ORDER_STATUSES.ACCEPTED,
    ORDER_STATUSES.CANCELLED,
  ]),
  [ORDER_STATUSES.ACCEPTED]: Object.freeze([
    ORDER_STATUSES.READY,
    ORDER_STATUSES.CANCELLED,
  ]),
  [ORDER_STATUSES.READY]: Object.freeze([
    ORDER_STATUSES.PICKED_UP,
    ORDER_STATUSES.CANCELLED,
  ]),
  [ORDER_STATUSES.PICKED_UP]: Object.freeze([ORDER_STATUSES.DELIVERED]),
  [ORDER_STATUSES.DELIVERED]: Object.freeze([]),
  [ORDER_STATUSES.CANCELLED]: Object.freeze([]),
});

export function canTransition(fromStatus, toStatus) {
  const allowed = ALLOWED_TRANSITIONS[fromStatus];
  return Array.isArray(allowed) && allowed.includes(toStatus);
}

export function assertValidTransition(fromStatus, toStatus, paymentStatus) {
  if (
    toStatus === ORDER_STATUSES.CANCELLED &&
    (fromStatus === ORDER_STATUSES.PICKED_UP ||
      fromStatus === ORDER_STATUSES.DELIVERED)
  ) {
    throw new AppError(
      409,
      'CANNOT_CANCEL_AFTER_PICKUP',
      `Order cannot be cancelled once in ${fromStatus} status`,
      { fromStatus, toStatus },
    );
  }

  if (!canTransition(fromStatus, toStatus)) {
    throw new AppError(
      409,
      'INVALID_STATE_TRANSITION',
      `Cannot transition order from ${fromStatus} to ${toStatus}`,
      { fromStatus, toStatus },
    );
  }

  if (
    fromStatus === ORDER_STATUSES.PLACED &&
    toStatus === ORDER_STATUSES.ACCEPTED &&
    paymentStatus !== 'SUCCEEDED'
  ) {
    throw new AppError(
      409,
      'PAYMENT_REQUIRED',
      'Order payment must succeed before it can be accepted',
      { fromStatus, toStatus, paymentStatus: paymentStatus ?? null },
    );
  }
}
