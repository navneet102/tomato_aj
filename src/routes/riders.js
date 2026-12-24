import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireRoles } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { recordRiderLocation } from '../services/locationService.js';
import { AppError } from '../utils/errors.js';

const riderIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const locationBodySchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  timestamp: z.number().optional(),
});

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

export default ridersRouter;
