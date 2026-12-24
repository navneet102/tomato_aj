import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { query, withTransaction } from '../db/index.js';
import { authenticate, requireRoles } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { getRedisClient } from '../redis/client.js';
import { riderActiveOrdersKey } from '../services/locationService.js';
import { AppError } from '../utils/errors.js';
import {
  ORDER_STATUSES,
  ORDER_STATUS_VALUES,
  assertValidTransition,
} from '../services/orderStateMachine.js';
import {
  enqueueDispatchHook,
  formatOrderResponse,
  hashRequestPayload,
  recordOrderEvent,
} from '../services/orderService.js';

const orderIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const orderItemSchema = z
  .object({
    name: z.string().min(1),
    qty: z.number().int().positive().default(1),
    price: z.number().nonnegative().optional(),
  })
  .passthrough();

const createOrderBodySchema = z
  .object({
    restaurant_id: z.string().uuid(),
    items: z.array(orderItemSchema).min(1),
    total: z.number().nonnegative().optional(),
    dropoff_lat: z.number().min(-90).max(90).optional(),
    dropoff_lng: z.number().min(-180).max(180).optional(),
    dropoff: z
      .object({
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
      })
      .optional(),
  })
  .superRefine((data, ctx) => {
    const hasFlat =
      data.dropoff_lat !== undefined && data.dropoff_lng !== undefined;
    const hasNested = data.dropoff !== undefined;
    if (!hasFlat && !hasNested) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['dropoff'],
        message: 'Provide either dropoff_lat/dropoff_lng or dropoff { lat, lng }',
      });
    }
  });

const updateStatusBodySchema = z.object({
  status: z.enum(ORDER_STATUS_VALUES),
  reason: z.string().max(500).optional(),
});

function computeOrderTotal(items, explicitTotal) {
  if (explicitTotal !== undefined) {
    return Number(explicitTotal.toFixed(2));
  }
  const sum = items.reduce(
    (acc, item) => acc + (item.price ?? 0) * (item.qty ?? 1),
    0,
  );
  return Number(sum.toFixed(2));
}

async function isRestaurantOwner(dbClient, user, restaurantId) {
  if (user.restaurant_id) {
    return user.restaurant_id === restaurantId;
  }
  const result = await dbClient.query(
    'SELECT owner_user_id FROM restaurants WHERE id = $1',
    [restaurantId],
  );
  return (
    result.rowCount > 0 && result.rows[0].owner_user_id === user.id
  );
}

async function isAssignedRider(dbClient, user, riderId) {
  if (!riderId) return false;
  if (user.rider_id) {
    return user.rider_id === riderId;
  }
  const result = await dbClient.query(
    'SELECT user_id FROM riders WHERE id = $1',
    [riderId],
  );
  return result.rowCount > 0 && result.rows[0].user_id === user.id;
}

async function canReadOrder(dbClient, user, order) {
  switch (user.role) {
    case 'admin':
      return true;
    case 'customer':
      return order.customer_id === user.id;
    case 'restaurant':
      return isRestaurantOwner(dbClient, user, order.restaurant_id);
    case 'rider':
      return isAssignedRider(dbClient, user, order.rider_id);
    default:
      return false;
  }
}

async function assertRoleCanTransition(dbClient, user, order, nextStatus) {
  if (user.role === 'admin') {
    return;
  }

  if (user.role === 'customer') {
    if (order.customer_id !== user.id) {
      throw AppError.forbidden('You do not own this order');
    }
    if (nextStatus !== ORDER_STATUSES.CANCELLED) {
      throw AppError.forbidden('Customers may only cancel orders before pickup');
    }
    return;
  }

  if (user.role === 'restaurant') {
    const owns = await isRestaurantOwner(dbClient, user, order.restaurant_id);
    if (!owns) {
      throw AppError.forbidden('You do not manage this restaurant order');
    }
    const allowed =
      (order.status === ORDER_STATUSES.PLACED &&
        nextStatus === ORDER_STATUSES.ACCEPTED) ||
      (order.status === ORDER_STATUSES.ACCEPTED &&
        nextStatus === ORDER_STATUSES.READY) ||
      nextStatus === ORDER_STATUSES.CANCELLED;
    if (!allowed) {
      throw AppError.forbidden(
        `Restaurants cannot transition order from ${order.status} to ${nextStatus}`,
      );
    }
    return;
  }

  if (user.role === 'rider') {
    const assigned = await isAssignedRider(dbClient, user, order.rider_id);
    if (!assigned) {
      throw AppError.forbidden('You are not assigned to this order');
    }
    const allowed =
      (order.status === ORDER_STATUSES.READY &&
        nextStatus === ORDER_STATUSES.PICKED_UP) ||
      (order.status === ORDER_STATUSES.PICKED_UP &&
        nextStatus === ORDER_STATUSES.DELIVERED);
    if (!allowed) {
      throw AppError.forbidden(
        `Riders cannot transition order from ${order.status} to ${nextStatus}`,
      );
    }
    return;
  }

  throw AppError.forbidden('Insufficient permissions');
}

export const ordersRouter = Router();

ordersRouter.post(
  '/',
  authenticate,
  requireRoles('customer', 'admin'),
  validate({ body: createOrderBodySchema }),
  async (req, res, next) => {
    try {
      const rawKey = req.headers['idempotency-key'];
      const idempotencyKey =
        typeof rawKey === 'string' ? rawKey.trim() : '';

      if (!idempotencyKey) {
        throw new AppError(
          400,
          'MISSING_IDEMPOTENCY_KEY',
          'Idempotency-Key header is required',
        );
      }

      const body = req.validated.body;
      const dropoffLat =
        body.dropoff_lat !== undefined ? body.dropoff_lat : body.dropoff.lat;
      const dropoffLng =
        body.dropoff_lng !== undefined ? body.dropoff_lng : body.dropoff.lng;
      const total = computeOrderTotal(body.items, body.total);

      const hashInput = {
        restaurant_id: body.restaurant_id,
        items: body.items,
        total,
        dropoff_lat: dropoffLat,
        dropoff_lng: dropoffLng,
      };
      const requestHash = hashRequestPayload(hashInput);

      const outcome = await withTransaction(async (client) => {
        const existingKey = await client.query(
          `SELECT key, request_hash, response_status, response_body
           FROM idempotency_keys
           WHERE key = $1
           FOR UPDATE`,
          [idempotencyKey],
        );

        if (existingKey.rowCount > 0) {
          const row = existingKey.rows[0];
          if (row.request_hash !== requestHash) {
            throw new AppError(
              409,
              'IDEMPOTENCY_CONFLICT',
              'Idempotency-Key already used with a different request payload',
            );
          }
          return {
            status: row.response_status ?? 200,
            body: row.response_body,
          };
        }

        const orderId = crypto.randomUUID();
        const inserted = await client.query(
          `INSERT INTO orders
             (id, customer_id, restaurant_id, status, payment_status, items, total, dropoff_lat, dropoff_lng)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)
           RETURNING *`,
          [
            orderId,
            req.user.id,
            body.restaurant_id,
            ORDER_STATUSES.PLACED,
            'PENDING',
            JSON.stringify(body.items),
            total,
            dropoffLat,
            dropoffLng,
          ],
        );

        const order = inserted.rows[0];
        const responseBody = formatOrderResponse(order);

        await recordOrderEvent(client, {
          orderId: order.id,
          eventType: 'ORDER_PLACED',
          actorId: req.user.id,
          actorRole: req.user.role,
          fromStatus: null,
          toStatus: ORDER_STATUSES.PLACED,
          payload: {
            restaurant_id: body.restaurant_id,
            items: body.items,
            total,
            dropoff_lat: dropoffLat,
            dropoff_lng: dropoffLng,
          },
        });

        await client.query(
          `INSERT INTO idempotency_keys
             (key, user_id, endpoint, request_hash, response_status, response_body)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
          [
            idempotencyKey,
            req.user.id,
            'POST /api/orders',
            requestHash,
            201,
            JSON.stringify(responseBody),
          ],
        );

        return { status: 201, body: responseBody };
      });

      return res.status(outcome.status).json(outcome.body);
    } catch (err) {
      return next(err);
    }
  },
);

ordersRouter.get(
  '/:id',
  authenticate,
  validate({ params: orderIdParamsSchema }),
  async (req, res, next) => {
    try {
      const { id } = req.validated.params;
      const result = await query('SELECT * FROM orders WHERE id = $1', [id]);

      if (result.rowCount === 0) {
        throw AppError.notFound('Order not found');
      }

      const order = result.rows[0];
      const allowed = await canReadOrder({ query }, req.user, order);
      if (!allowed) {
        throw AppError.forbidden('You do not have permission to view this order');
      }

      return res.status(200).json(formatOrderResponse(order));
    } catch (err) {
      return next(err);
    }
  },
);

ordersRouter.post(
  '/:id/status',
  authenticate,
  validate({
    params: orderIdParamsSchema,
    body: updateStatusBodySchema,
  }),
  async (req, res, next) => {
    try {
      const { id } = req.validated.params;
      const { status: nextStatus, reason } = req.validated.body;

      const updatedOrder = await withTransaction(async (client) => {
        const result = await client.query(
          'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
          [id],
        );

        if (result.rowCount === 0) {
          throw AppError.notFound('Order not found');
        }

        const order = result.rows[0];

        await assertRoleCanTransition(client, req.user, order, nextStatus);
        assertValidTransition(order.status, nextStatus, order.payment_status);

        if (
          (nextStatus === ORDER_STATUSES.CANCELLED ||
            nextStatus === ORDER_STATUSES.DELIVERED) &&
          order.rider_id
        ) {
          await client.query(
            `UPDATE riders
             SET active_orders = GREATEST(active_orders - 1, 0),
                 updated_at = NOW()
             WHERE id = $1`,
            [order.rider_id],
          );
        }

        const updated = await client.query(
          `UPDATE orders
           SET status = $1,
               updated_at = NOW()
           WHERE id = $2
           RETURNING *`,
          [nextStatus, id],
        );

        const nextOrder = updated.rows[0];

        await recordOrderEvent(client, {
          orderId: nextOrder.id,
          eventType:
            nextStatus === ORDER_STATUSES.CANCELLED
              ? 'ORDER_CANCELLED'
              : 'STATUS_CHANGED',
          actorId: req.user.id,
          actorRole: req.user.role,
          fromStatus: order.status,
          toStatus: nextStatus,
          payload: reason ? { reason } : {},
        });

        return nextOrder;
      });

      if (
        (nextStatus === ORDER_STATUSES.DELIVERED ||
          nextStatus === ORDER_STATUSES.CANCELLED) &&
        updatedOrder.rider_id
      ) {
        try {
          const redis = getRedisClient();
          await redis.srem(
            riderActiveOrdersKey(updatedOrder.rider_id),
            updatedOrder.id,
          );
        } catch (err) {
          console.warn(
            `[orders] best-effort SREM failed for order ${updatedOrder.id}: ${err.message}`,
          );
        }
      }

      if (nextStatus === ORDER_STATUSES.READY) {
        Promise.resolve()
          .then(() => enqueueDispatchHook(updatedOrder))
          .catch((err) => {
            console.error('Failed to enqueue dispatch hook for order', updatedOrder.id, err);
          });
      }

      return res.status(200).json(formatOrderResponse(updatedOrder));
    } catch (err) {
      return next(err);
    }
  },
);

export default ordersRouter;
