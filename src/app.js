import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { openApiSpec } from './docs/openapi.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { rateLimiter } from './middleware/rateLimiter.js';
import { evalRouter } from './routes/eval.js';
import { opsRouter } from './routes/ops.js';
import { ordersRouter } from './routes/orders.js';
import { paymentsRouter } from './routes/payments.js';
import { ridersRouter } from './routes/riders.js';
import { supportRouter } from './routes/support.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_DIR = path.join(__dirname, '..', 'public', 'dashboard');

export function createApp() {
  const app = express();

  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(cors());

  app.use(
    '/api/payments/webhook',
    express.raw({ type: 'application/json', limit: '1mb' }),
  );
  app.use('/api/payments', paymentsRouter);

  app.use(express.json());
  app.use(rateLimiter());

  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok', service: 'tomato-dispatch' });
  });

  app.get('/docs/openapi.json', (_req, res) => {
    res.status(200).json(openApiSpec);
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));
  app.use('/dashboard', express.static(DASHBOARD_DIR));

  app.use('/api/eval', evalRouter);
  app.use('/api/ops', opsRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/riders', ridersRouter);
  app.use('/api/support', supportRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

export default createApp;
