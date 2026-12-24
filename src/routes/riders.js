import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db/index.js';
import { authenticate, requireRoles } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { acceptOfferAtomic } from '../services/acceptOfferService.js';
import { recordRiderLocation } from '../services/locationService.js';
import { AppError } from '../utils/errors.js';

const riderIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const offerAcceptParamsSchema = z.object({
  id: z.string().uuid(),
  offerId: z.string().uuid(),
});

const locationBodySchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  timestamp: z.number().optional(),
});

function assertRiderOwnership(user, riderId) {
  if (user.role === 'rider') {
    const ownedRiderId = user.rider_id ?? user.id;
    if (ownedRiderId !== riderId) {
      throw AppError.forbidden('You can only access your own rider resources');
    }
  }
}

export const ridersRouter = Router();

ridersRouter.post(
  '/:id/location',
  authenticate,
  requireRoles('rider', 'admin'),
  validate({
    params: riderIdParamsSchema,
    body: locationBodySchema,
  }),
  async (req, res, next) => {
    try {
      const { id } = req.validated.params;
      const { lat, lng, timestamp } = req.validated.body;

      if (req.user.role === 'rider') {
        const ownedRiderId = req.user.rider_id ?? req.user.id;
        if (ownedRiderId !== id) {
          throw AppError.forbidden('You can only update your own location');
        }
      }

      const timestampSec =
        timestamp !== undefined
          ? timestamp > 1e12
            ? Math.floor(timestamp / 1000)
            : Math.floor(timestamp)
          : undefined;

      const result = await recordRiderLocation({
        riderId: id,
        lat,
        lng,
        timestampSec,
      });

      return res.status(200).json({ ok: true, ...result });
    } catch (err) {
      return next(err);
    }
  },
);

ridersRouter.get(
  '/:id/offers',
  authenticate,
  requireRoles('rider', 'admin'),
  validate({
    params: riderIdParamsSchema,
  }),
  async (req, res, next) => {
    try {
      const { id } = req.validated.params;
      assertRiderOwnership(req.user, id);

      const result = await query(
        `SELECT id AS offer_id, order_id
         FROM offers
         WHERE rider_id = $1
           AND status = 'PENDING'
           AND expires_at > NOW()
         ORDER BY created_at DESC`,
        [id],
      );

      const offers = result.rows.map((row) => ({
        offer_id: row.offer_id,
        order_id: row.order_id,
      }));

      return res.status(200).json({ offers });
    } catch (err) {
      return next(err);
    }
  },
);

ridersRouter.post(
  '/:id/offers/:offerId/accept',
  authenticate,
  requireRoles('rider', 'admin'),
  validate({
    params: offerAcceptParamsSchema,
  }),
  async (req, res, next) => {
    try {
      const { id, offerId } = req.validated.params;
      assertRiderOwnership(req.user, id);

      const result = await acceptOfferAtomic({
        riderId: id,
        offerId,
      });

      return res.status(200).json(result);
    } catch (err) {
      return next(err);
    }
  },
);

export default ridersRouter;
