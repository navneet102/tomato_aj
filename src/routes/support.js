import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireRoles } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { askSupportAgent } from '../services/supportService.js';

const askBodySchema = z.object({
  order_id: z.string().uuid(),
  question: z.string().min(1).max(1000),
});

export const supportRouter = Router();

supportRouter.post(
  '/ask',
  authenticate,
  requireRoles('customer', 'restaurant', 'rider', 'admin'),
  validate({ body: askBodySchema }),
  async (req, res, next) => {
    try {
      const { order_id, question } = req.validated.body;
      const result = await askSupportAgent({
        orderId: order_id,
        question,
        user: req.user,
      });
      return res.status(200).json(result);
    } catch (err) {
      return next(err);
    }
  },
);

export default supportRouter;
