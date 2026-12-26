import { Router } from 'express';
import { getAllSurgeZones } from '../services/surgeService.js';

export const opsRouter = Router();

opsRouter.get('/surge', async (_req, res, next) => {
  try {
    const data = await getAllSurgeZones();
    return res.status(200).json(data);
  } catch (err) {
    return next(err);
  }
});

export default opsRouter;
