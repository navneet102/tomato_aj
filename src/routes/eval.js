import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config/index.js';
import { withTransaction } from '../db/index.js';
import { validate } from '../middleware/validate.js';
import { getRedisClient } from '../redis/client.js';
import { AppError } from '../utils/errors.js';
import { signToken } from '../utils/jwt.js';

const DEFAULT_NEAR = { lat: 28.6139, lng: 77.209 };

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(100).default(1),
  restaurants: z.number().int().min(0).max(100).default(1),
  customers: z.number().int().min(0).max(100).default(1),
  near: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .default(DEFAULT_NEAR),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

function jitterCoord(base, maxDelta, min, max) {
  const offset = (Math.random() * 2 - 1) * maxDelta;
  return Math.min(max, Math.max(min, Number((base + offset).toFixed(6))));
}

function shortTag() {
  return crypto.randomBytes(4).toString('hex');
}

export const evalRouter = Router();

evalRouter.post(
  '/actors',
  (req, _res, next) => {
    if (!config.enableEvalHooks) {
      return next(AppError.notFound('Eval hooks are disabled'));
    }
    return next();
  },
  validate({ body: evalActorsSchema }),
  async (req, res, next) => {
    try {
      const {
        riders: riderCount,
        restaurants: restaurantCount,
        customers: customerCount,
        near,
        rider_capacity: riderCapacity,
      } = req.body;

      const tag = shortTag();
      const riderGeoSeeds = [];

      const result = await withTransaction(async (client) => {
        const customers = [];
        for (let i = 0; i < customerCount; i += 1) {
          const customerId = crypto.randomUUID();
          const email = `eval.customer.${tag}.${i}@tomato.local`;
          const name = `Eval Customer ${i + 1}`;

          await client.query(
            `INSERT INTO users (id, email, name, role)
             VALUES ($1, $2, $3, 'customer')`,
            [customerId, email, name],
          );

          const token = signToken({ sub: customerId, role: 'customer' });
          customers.push({ id: customerId, token });
        }

        const restaurants = [];
        for (let i = 0; i < restaurantCount; i += 1) {
          const ownerId = crypto.randomUUID();
          const restaurantId = crypto.randomUUID();
          const email = `eval.restaurant.${tag}.${i}@tomato.local`;
          const ownerName = `Eval Owner ${i + 1}`;
          const restaurantName = `Eval Restaurant ${i + 1}`;
          const lat = jitterCoord(near.lat, 0.005, -90, 90);
          const lng = jitterCoord(near.lng, 0.005, -180, 180);

          await client.query(
            `INSERT INTO users (id, email, name, role)
             VALUES ($1, $2, $3, 'restaurant')`,
            [ownerId, email, ownerName],
          );

          await client.query(
            `INSERT INTO restaurants (id, owner_user_id, name, lat, lng)
             VALUES ($1, $2, $3, $4, $5)`,
            [restaurantId, ownerId, restaurantName, lat, lng],
          );

          const token = signToken({
            sub: ownerId,
            role: 'restaurant',
            restaurant_id: restaurantId,
          });
          restaurants.push({ id: restaurantId, token });
        }

        const riders = [];
        for (let i = 0; i < riderCount; i += 1) {
          const riderUserId = crypto.randomUUID();
          const riderId = crypto.randomUUID();
          const email = `eval.rider.${tag}.${i}@tomato.local`;
          const name = `Eval Rider ${i + 1}`;
          const lat = jitterCoord(near.lat, 0.005, -90, 90);
          const lng = jitterCoord(near.lng, 0.005, -180, 180);

          await client.query(
            `INSERT INTO users (id, email, name, role)
             VALUES ($1, $2, $3, 'rider')`,
            [riderUserId, email, name],
          );

          await client.query(
            `INSERT INTO riders (id, user_id, name, lat, lng, capacity, active_orders, is_available)
             VALUES ($1, $2, $3, $4, $5, $6, 0, TRUE)`,
            [riderId, riderUserId, name, lat, lng, riderCapacity],
          );

          riderGeoSeeds.push({ id: riderId, lat, lng });

          const token = signToken({
            sub: riderUserId,
            role: 'rider',
            rider_id: riderId,
          });
          riders.push({ id: riderId, token, capacity: riderCapacity });
        }

        return { riders, restaurants, customers };
      });

      if (riderGeoSeeds.length > 0) {
        try {
          const redis = getRedisClient();
          if (redis.status === 'wait') {
            await redis.connect();
          }
          const epochSec = Math.floor(Date.now() / 1000);
          const pipeline = redis.pipeline();
          for (const rider of riderGeoSeeds) {
            pipeline.geoadd('riders:geo', rider.lng, rider.lat, rider.id);
            pipeline.zadd('riders:last_seen', epochSec, rider.id);
          }
          await pipeline.exec();
        } catch (err) {
          console.warn(
            `[eval] failed to seed Redis geo/heartbeat for riders: ${err.message}`,
          );
        }
      }

      return res.status(201).json(result);
    } catch (err) {
      return next(err);
    }
  },
);

export default evalRouter;
