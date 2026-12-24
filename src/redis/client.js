import Redis from 'ioredis';
import { config } from '../config/index.js';

let singletonClient = null;
const subscriberClients = new Set();

function buildRedisOptions() {
  return {
    lazyConnect: true,
    maxRetriesPerRequest: null,
    retryStrategy(times) {
      return Math.min(times * 200, 3000);
    },
  };
}

function attachQuietListeners(client, label) {
  let lastLoggedAt = 0;

  client.on('error', (err) => {
    const now = Date.now();
    if (now - lastLoggedAt > 10000) {
      lastLoggedAt = now;
      console.warn(`[redis:${label}] connection error: ${err.message}`);
    }
  });

  client.on('reconnecting', () => {
    const now = Date.now();
    if (now - lastLoggedAt > 10000) {
      lastLoggedAt = now;
      console.warn(`[redis:${label}] reconnecting...`);
    }
  });
}

export function getRedisClient() {
  if (!singletonClient) {
    singletonClient = new Redis(config.redisUrl, buildRedisOptions());
    attachQuietListeners(singletonClient, 'client');
  }
  return singletonClient;
}

export function createRedisSubscriber() {
  const subscriber = new Redis(config.redisUrl, buildRedisOptions());
  attachQuietListeners(subscriber, 'subscriber');
  subscriberClients.add(subscriber);
  return subscriber;
}

export function createBullMQConnection() {
  const connection = new Redis(config.redisUrl, buildRedisOptions());
  attachQuietListeners(connection, 'bullmq');
  return connection;
}

async function safeCloseClient(client) {
  if (!client) return;
  try {
    if (client.status !== 'end' && client.status !== 'close') {
      await client.quit();
    }
  } catch {
    try {
      client.disconnect();
    } catch {
      // Ignore disconnect errors during shutdown
    }
  }
}

export async function closeRedis() {
  const tasks = [];

  if (singletonClient) {
    const client = singletonClient;
    singletonClient = null;
    tasks.push(safeCloseClient(client));
  }

  for (const subscriber of subscriberClients) {
    subscriberClients.delete(subscriber);
    tasks.push(safeCloseClient(subscriber));
  }

  await Promise.all(tasks);
}
