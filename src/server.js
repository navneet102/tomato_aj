import { createApp } from './app.js';
import { config } from './config/index.js';
import { closePool } from './db/pool.js';
import { closeRedis } from './redis/client.js';
import {
  closeDispatch,
  registerDispatchHook,
  startDispatchWorker,
} from './services/dispatchQueue.js';
import {
  startOfflineSweeper,
  stopOfflineSweeper,
} from './services/locationService.js';

const app = createApp();

registerDispatchHook();
startOfflineSweeper();
startDispatchWorker();

const server = app.listen(config.port, () => {
  console.log(
    `tomato-dispatch listening on port ${config.port} (${config.nodeEnv})`
  );
});

let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;

  console.log(`Received ${signal}, shutting down gracefully...`);
  stopOfflineSweeper();

  server.close(async () => {
    console.log('HTTP server closed.');
    await closeDispatch();
    await Promise.allSettled([closeRedis(), closePool()]);
    process.exit(0);
  });

  setTimeout(() => {
    console.error('Forced shutdown after timeout.');
    process.exit(1);
  }, 10000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
