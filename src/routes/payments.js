import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config/index.js';
import { withTransaction } from '../db/index.js';
import { recordOrderEvent } from '../services/orderService.js';
import { AppError } from '../utils/errors.js';
import { verifyWebhookSignature } from '../utils/webhookSignature.js';

const webhookPayloadSchema = z.object({
  id: z.string().min(1),
  type: z.enum(['payment.succeeded', 'payment.failed']),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().nonnegative().optional(),
  }),
});

export const paymentsRouter = Router();

paymentsRouter.post('/webhook', async (req, res, next) => {
  try {
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.isBuffer(req.rawBody)
        ? req.rawBody
        : null;

    const verification = verifyWebhookSignature({
      header: req.get('x-signature'),
      rawBody: rawBody ?? Buffer.alloc(0),
      secret: config.webhookSecret,
    });

    if (!verification.ok) {
      throw new AppError(401, verification.code, verification.message);
    }

    if (!rawBody) {
      throw new AppError(
        400,
        'INVALID_JSON',
        'Raw JSON request body is required',
      );
    }

    let parsedJson;
    try {
      parsedJson = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new AppError(400, 'INVALID_JSON', 'Malformed JSON request body');
    }

    const payload = webhookPayloadSchema.parse(parsedJson);
    const { id, type, data } = payload;
    const { order_id: orderId, amount } = data;

    const result = await withTransaction(async (client) => {
      const inserted = await client.query(
        `INSERT INTO payment_webhooks (id, event_type, order_id, amount, payload)
         VALUES ($1, $2, $3, $4, $5::jsonb)
         ON CONFLICT (id) DO NOTHING
         RETURNING id`,
        [
          id,
          type,
          orderId,
          amount ?? null,
          JSON.stringify(payload),
        ],
      );

      if (inserted.rowCount === 0) {
        return {
          received: true,
          duplicate: true,
          webhook_id: id,
        };
      }

      const orderResult = await client.query(
        'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
        [orderId],
      );

      if (orderResult.rowCount === 0) {
        throw AppError.notFound('Order not found');
      }

      const isSucceeded = type === 'payment.succeeded';
      const paymentStatus = isSucceeded ? 'SUCCEEDED' : 'FAILED';
      const eventType = isSucceeded ? 'PAYMENT_SUCCEEDED' : 'PAYMENT_FAILED';

      await client.query(
        `UPDATE orders
         SET payment_status = $1,
             updated_at = NOW()
         WHERE id = $2`,
        [paymentStatus, orderId],
      );

      await recordOrderEvent(client, {
        orderId,
        eventType,
        payload: {
          webhook_id: id,
          amount,
        },
      });

      return {
        received: true,
        duplicate: false,
        webhook_id: id,
        order_id: orderId,
        payment_status: paymentStatus,
      };
    });

    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
});

export default paymentsRouter;
