import { withTransaction } from '../db/index.js';
import { getRedisClient } from '../redis/client.js';
import { AppError } from '../utils/errors.js';
import { orderTrackChannel, riderActiveOrdersKey } from './locationService.js';
import { recordOrderEvent } from './orderService.js';

export async function acceptOfferAtomic({ riderId, offerId }) {
  const txResult = await withTransaction(async (client) => {
    // Deterministic lock order: offers -> orders -> riders
    const offerResult = await client.query(
      `SELECT *, (expires_at <= NOW()) AS is_expired
       FROM offers
       WHERE id = $1
       FOR UPDATE`,
      [offerId],
    );

    if (offerResult.rowCount === 0) {
      throw AppError.notFound('Offer not found');
    }

    const offer = offerResult.rows[0];
    if (offer.rider_id !== riderId) {
      throw AppError.forbidden('You do not own this offer');
    }

    const orderResult = await client.query(
      'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
      [offer.order_id],
    );

    if (orderResult.rowCount === 0) {
      throw AppError.notFound('Order not found');
    }

    const order = orderResult.rows[0];

    const riderResult = await client.query(
      'SELECT * FROM riders WHERE id = $1 FOR UPDATE',
      [riderId],
    );

    if (riderResult.rowCount === 0) {
      throw AppError.notFound('Rider not found');
    }

    const rider = riderResult.rows[0];

    // Post-timeout race guard
    const expiredByClock = new Date(offer.expires_at).getTime() <= Date.now();
    if (offer.status !== 'PENDING' || offer.is_expired || expiredByClock) {
      throw new AppError(
        409,
        'OFFER_EXPIRED',
        'Offer is no longer active or has expired',
      );
    }

    // Double-assignment guard
    if (order.rider_id !== null) {
      throw new AppError(
        409,
        'ORDER_ALREADY_ASSIGNED',
        'Order has already been assigned to a rider',
      );
    }

    if (order.status !== 'READY') {
      throw new AppError(
        409,
        'ORDER_NOT_READY',
        'Order is not ready for rider assignment',
      );
    }

    // Capacity guard
    if (rider.active_orders >= rider.capacity) {
      throw new AppError(
        409,
        'RIDER_AT_CAPACITY',
        'Rider has reached maximum active order capacity',
      );
    }

    await client.query(
      `UPDATE offers
       SET status = 'ACCEPTED',
           responded_at = NOW()
       WHERE id = $1`,
      [offerId],
    );

    await client.query(
      `UPDATE offers
       SET status = 'REJECTED',
           responded_at = NOW()
       WHERE order_id = $1
         AND id <> $2
         AND status = 'PENDING'`,
      [order.id, offerId],
    );

    await client.query(
      `UPDATE orders
       SET rider_id = $1,
           updated_at = NOW()
       WHERE id = $2`,
      [riderId, order.id],
    );

    await client.query(
      `UPDATE riders
       SET active_orders = active_orders + 1,
           updated_at = NOW()
       WHERE id = $1`,
      [riderId],
    );

    await recordOrderEvent(client, {
      orderId: order.id,
      eventType: 'OFFER_ACCEPTED',
      actorId: riderId,
      actorRole: 'rider',
      payload: {
        offer_id: offerId,
        rider_id: riderId,
      },
    });

    return {
      order_id: order.id,
      offer_id: offerId,
      rider_id: riderId,
      order_status: order.status,
      active_orders: rider.active_orders + 1,
    };
  });

  // Best-effort Redis updates after transaction commit
  try {
    const redis = getRedisClient();
    const pipeline = redis.pipeline();
    pipeline.sadd(riderActiveOrdersKey(riderId), txResult.order_id);
    pipeline.publish(
      orderTrackChannel(txResult.order_id),
      JSON.stringify({
        type: 'status',
        order_id: txResult.order_id,
        status: txResult.order_status,
        rider_id: riderId,
      }),
    );
    await pipeline.exec();
  } catch (err) {
    console.warn(
      `[acceptOfferService] best-effort Redis publish failed for order ${txResult.order_id}: ${err.message}`,
    );
  }

  return {
    order_id: txResult.order_id,
    offer_id: txResult.offer_id,
    rider_id: txResult.rider_id,
    status: 'ACCEPTED',
    active_orders: txResult.active_orders,
  };
}
