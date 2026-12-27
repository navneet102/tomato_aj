import crypto from 'node:crypto';
import { computeSignature } from '../src/utils/webhookSignature.js';

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eqIdx = arg.indexOf('=');
    if (eqIdx !== -1) {
      flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      flags[arg.slice(2)] = argv[i + 1];
      i += 1;
    } else {
      flags[arg.slice(2)] = 'true';
    }
  }
  return flags;
}

const flags = parseArgs(process.argv.slice(2));

function getStr(flagName, envName, fallback) {
  if (flags[flagName] !== undefined) return String(flags[flagName]);
  if (process.env[envName] !== undefined && process.env[envName] !== '') {
    return String(process.env[envName]);
  }
  return fallback;
}

function getNum(flagName, envName, fallback) {
  const raw = getStr(flagName, envName, String(fallback));
  const num = Number(raw);
  return Number.isFinite(num) ? num : fallback;
}

const CONFIG = {
  baseUrl: getStr('base-url', 'BASE_URL', 'http://localhost:3000').replace(/\/+$/, ''),
  webhookSecret: getStr('webhook-secret', 'WEBHOOK_SECRET', 'whsec_aiopen_r2_test'),
  riders: Math.max(1, Math.trunc(getNum('riders', 'RIDERS', 100))),
  orders: Math.max(1, Math.trunc(getNum('orders', 'ORDERS', 200))),
  restaurants: Math.max(1, Math.trunc(getNum('restaurants', 'RESTAURANTS', 10))),
  customers: Math.max(1, Math.trunc(getNum('customers', 'CUSTOMERS', 40))),
  riderCapacity: Math.max(1, Math.trunc(getNum('rider-capacity', 'RIDER_CAPACITY', 2))),
  centerLat: getNum('center-lat', 'CENTER_LAT', 28.6139),
  centerLng: getNum('center-lng', 'CENTER_LNG', 77.209),
  concurrency: Math.max(1, Math.trunc(getNum('concurrency', 'CONCURRENCY', 20))),
  pingIntervalMs: Math.max(250, Math.trunc(getNum('ping-interval-ms', 'PING_INTERVAL_MS', 1500))),
  offerWaveRounds: Math.max(1, Math.trunc(getNum('offer-waves', 'OFFER_WAVES', 12))),
  offerWaveDelayMs: Math.max(100, Math.trunc(getNum('offer-wave-delay-ms', 'OFFER_WAVE_DELAY_MS', 700))),
};

function jitterCoord(base, maxDelta) {
  const offset = (Math.random() * 2 - 1) * maxDelta;
  return Number((base + offset).toFixed(6));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function computeStats(samples) {
  if (!samples || samples.length === 0) {
    return { count: 0, avg: 0, p50: 0, p95: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const p50Idx = Math.min(sorted.length - 1, Math.floor(0.5 * (sorted.length - 1)));
  const p95Idx = Math.min(sorted.length - 1, Math.floor(0.95 * (sorted.length - 1)));
  return {
    count: sorted.length,
    avg: sum / sorted.length,
    p50: sorted[p50Idx],
    p95: sorted[p95Idx],
  };
}

function formatMs(val) {
  return `${val.toFixed(1)} ms`;
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;

  async function runner() {
    while (nextIdx < items.length) {
      const idx = nextIdx;
      nextIdx += 1;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const count = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: count }, () => runner()));
  return results;
}

async function jsonRequest(path, { method = 'GET', token, headers = {}, body, rawBody } = {}) {
  const reqHeaders = { ...headers };
  if (token) {
    reqHeaders.Authorization = `Bearer ${token}`;
  }
  let payload;
  if (rawBody !== undefined) {
    payload = rawBody;
    if (!reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
    }
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    if (!reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
    }
  }

  const start = performance.now();
  const res = await fetch(`${CONFIG.baseUrl}${path}`, {
    method,
    headers: reqHeaders,
    body: payload,
  });
  const elapsedMs = performance.now() - start;
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { ok: res.ok, status: res.status, json, text, elapsedMs };
}

async function seedActorsChunked() {
  const riders = [];
  const restaurants = [];
  const customers = [];

  let remRiders = CONFIG.riders;
  let remRestaurants = CONFIG.restaurants;
  let remCustomers = CONFIG.customers;

  while (remRiders > 0 || remRestaurants > 0 || remCustomers > 0) {
    const chunkRiders = Math.min(100, remRiders);
    const chunkRestaurants = Math.min(100, remRestaurants);
    const chunkCustomers = Math.min(100, remCustomers);

    const res = await jsonRequest('/api/eval/actors', {
      method: 'POST',
      body: {
        riders: chunkRiders,
        restaurants: chunkRestaurants,
        customers: chunkCustomers,
        near: { lat: CONFIG.centerLat, lng: CONFIG.centerLng },
        rider_capacity: CONFIG.riderCapacity,
      },
    });

    if (!res.ok || !res.json) {
      throw new Error(
        `Failed to seed actors (${res.status}): ${res.text || 'no body'}`,
      );
    }

    riders.push(...(res.json.riders || []));
    restaurants.push(...(res.json.restaurants || []));
    customers.push(...(res.json.customers || []));

    remRiders -= chunkRiders;
    remRestaurants -= chunkRestaurants;
    remCustomers -= chunkCustomers;
  }

  return { riders, restaurants, customers };
}

function createRiderPingController(riders) {
  const positions = new Map();
  for (const r of riders) {
    positions.set(r.id, {
      lat: jitterCoord(CONFIG.centerLat, 0.008),
      lng: jitterCoord(CONFIG.centerLng, 0.008),
    });
  }

  let running = false;
  let inFlight = null;
  let timer = null;
  const pingLatencies = [];
  let pingsSent = 0;
  let pingErrors = 0;

  async function sendBatch() {
    const batch = riders.slice(0, riders.length);
    await runWithConcurrency(batch, Math.min(CONFIG.concurrency, 25), async (rider) => {
      const pos = positions.get(rider.id);
      const nextPos = {
        lat: Number((pos.lat + (Math.random() * 2 - 1) * 0.0005).toFixed(6)),
        lng: Number((pos.lng + (Math.random() * 2 - 1) * 0.0005).toFixed(6)),
      };
      positions.set(rider.id, nextPos);
      try {
        const res = await jsonRequest(`/api/riders/${rider.id}/location`, {
          method: 'POST',
          token: rider.token,
          body: {
            lat: nextPos.lat,
            lng: nextPos.lng,
            timestamp: Math.floor(Date.now() / 1000),
          },
        });
        if (res.ok) {
          pingsSent += 1;
          pingLatencies.push(res.elapsedMs);
        } else {
          pingErrors += 1;
        }
      } catch {
        pingErrors += 1;
      }
    });
  }

  function start() {
    if (running) return;
    running = true;
    const tick = () => {
      if (!running) return;
      inFlight = sendBatch().finally(() => {
        inFlight = null;
        if (running) {
          timer = setTimeout(tick, CONFIG.pingIntervalMs);
        }
      });
    };
    timer = setTimeout(tick, CONFIG.pingIntervalMs);
  }

  async function stop() {
    running = false;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (inFlight) {
      await inFlight;
    }
  }

  return {
    sendBatch,
    start,
    stop,
    getMetrics: () => ({
      pingsSent,
      pingErrors,
      stats: computeStats(pingLatencies),
    }),
  };
}

async function main() {
  const startedAt = Date.now();
  console.log('=== Tomato Load Simulator ===');
  console.log(
    `Target: ${CONFIG.baseUrl} | Riders: ${CONFIG.riders} | Orders: ${CONFIG.orders} | Restaurants: ${CONFIG.restaurants} | Customers: ${CONFIG.customers} | Capacity: ${CONFIG.riderCapacity}`,
  );
  console.log(`Center: (${CONFIG.centerLat}, ${CONFIG.centerLng})\n`);

  // 1. Seed actors
  console.log('[1/5] Seeding actors via POST /api/eval/actors ...');
  const { riders, restaurants, customers } = await seedActorsChunked();
  console.log(
    `      Seeded ${riders.length} riders, ${restaurants.length} restaurants, ${customers.length} customers.`,
  );

  const restaurantById = new Map(restaurants.map((r) => [r.id, r]));
  const riderById = new Map(riders.map((r) => [r.id, r]));

  const pingController = createRiderPingController(riders);

  const metrics = {
    ordersCreated: 0,
    ordersPaid: 0,
    ordersReady: 0,
    ordersAssigned: 0,
    ordersDelivered: 0,
    doubleAssignments: 0,
    createLatencies: [],
    webhookLatencies: [],
    readyLatencies: [],
    acceptLatencies: [],
    errors: 0,
  };

  let activeSurgeZones = 0;
  let totalSurgeZones = 0;

  try {
    // 2. Initial GPS ping batch + start movement loop
    console.log('[2/5] Starting rider movement GPS ping loop ...');
    await pingController.sendBatch();
    pingController.start();

    // 3. Create orders -> payment webhook -> ACCEPTED -> READY
    console.log(
      `[3/5] Creating ${CONFIG.orders} orders, sending webhooks, transitioning PLACED -> ACCEPTED -> READY ...`,
    );
    const runTag = crypto.randomBytes(4).toString('hex');
    const createdOrders = [];

    await runWithConcurrency(
      Array.from({ length: CONFIG.orders }, (_, i) => i),
      CONFIG.concurrency,
      async (i) => {
        const customer = customers[i % customers.length];
        const restaurant = restaurants[i % restaurants.length];
        const total = Number((150 + (i % 7) * 45).toFixed(2));
        const idempotencyKey = `sim-${runTag}-order-${i}`;

        // Create order
        let createRes;
        try {
          createRes = await jsonRequest('/api/orders', {
            method: 'POST',
            token: customer.token,
            headers: { 'Idempotency-Key': idempotencyKey },
            body: {
              restaurant_id: restaurant.id,
              items: [{ name: `Dish ${i + 1}`, qty: 1, price: total }],
              total,
              dropoff_lat: jitterCoord(CONFIG.centerLat, 0.012),
              dropoff_lng: jitterCoord(CONFIG.centerLng, 0.012),
            },
          });
        } catch {
          metrics.errors += 1;
          return;
        }

        if (!createRes.ok || !createRes.json?.id) {
          metrics.errors += 1;
          return;
        }
        metrics.ordersCreated += 1;
        metrics.createLatencies.push(createRes.elapsedMs);
        const orderId = createRes.json.id;

        // Signed payment.succeeded webhook
        const webhookPayload = JSON.stringify({
          id: `wh_sim_${runTag}_${i}`,
          type: 'payment.succeeded',
          data: { order_id: orderId, amount: total },
        });
        const timestamp = Math.floor(Date.now() / 1000);
        const signature = computeSignature(
          CONFIG.webhookSecret,
          timestamp,
          Buffer.from(webhookPayload, 'utf8'),
        );

        let whRes;
        try {
          whRes = await jsonRequest('/api/payments/webhook', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Signature': `t=${timestamp},v1=${signature}`,
            },
            rawBody: webhookPayload,
          });
        } catch {
          metrics.errors += 1;
          return;
        }

        if (!whRes.ok) {
          metrics.errors += 1;
          return;
        }
        metrics.ordersPaid += 1;
        metrics.webhookLatencies.push(whRes.elapsedMs);

        // Transition PLACED -> ACCEPTED
        const rest = restaurantById.get(restaurant.id);
        let accRes;
        try {
          accRes = await jsonRequest(`/api/orders/${orderId}/status`, {
            method: 'POST',
            token: rest.token,
            body: { status: 'ACCEPTED' },
          });
        } catch {
          metrics.errors += 1;
          return;
        }
        if (!accRes.ok) {
          metrics.errors += 1;
          return;
        }

        // Transition ACCEPTED -> READY
        let readyRes;
        try {
          readyRes = await jsonRequest(`/api/orders/${orderId}/status`, {
            method: 'POST',
            token: rest.token,
            body: { status: 'READY' },
          });
        } catch {
          metrics.errors += 1;
          return;
        }
        if (!readyRes.ok) {
          metrics.errors += 1;
          return;
        }
        metrics.ordersReady += 1;
        metrics.readyLatencies.push(readyRes.elapsedMs);

        createdOrders.push({ id: orderId, restaurantId: restaurant.id });
      },
    );

    console.log(
      `      Created: ${metrics.ordersCreated} | Paid: ${metrics.ordersPaid} | READY: ${metrics.ordersReady}`,
    );

    // 4. Poll offers in waves & accept
    console.log(
      `[4/5] Polling rider offers (up to ${CONFIG.offerWaveRounds} waves) and accepting ...`,
    );
    const assignedOrderToRider = new Map();
    const assignments = [];

    for (let wave = 1; wave <= CONFIG.offerWaveRounds; wave += 1) {
      if (assignedOrderToRider.size >= metrics.ordersReady && metrics.ordersReady > 0) {
        break;
      }

      const pendingOffers = [];
      await runWithConcurrency(riders, CONFIG.concurrency, async (rider) => {
        try {
          const res = await jsonRequest(`/api/riders/${rider.id}/offers`, {
            token: rider.token,
          });
          if (res.ok && Array.isArray(res.json?.offers)) {
            for (const offer of res.json.offers) {
              pendingOffers.push({
                riderId: rider.id,
                token: rider.token,
                offerId: offer.offer_id,
                orderId: offer.order_id,
              });
            }
          }
        } catch {
          // ignore transient polling error
        }
      });

      if (pendingOffers.length > 0) {
        await runWithConcurrency(
          pendingOffers,
          CONFIG.concurrency,
          async (item) => {
            try {
              const res = await jsonRequest(
                `/api/riders/${item.riderId}/offers/${item.offerId}/accept`,
                {
                  method: 'POST',
                  token: item.token,
                },
              );
              if (res.ok) {
                metrics.acceptLatencies.push(res.elapsedMs);
                const prevRider = assignedOrderToRider.get(item.orderId);
                if (prevRider && prevRider !== item.riderId) {
                  metrics.doubleAssignments += 1;
                } else if (!prevRider) {
                  assignedOrderToRider.set(item.orderId, item.riderId);
                  metrics.ordersAssigned += 1;
                  assignments.push({
                    orderId: item.orderId,
                    riderId: item.riderId,
                  });
                }
              }
            } catch {
              // offer may already be expired or taken
            }
          },
        );
      }

      if (assignedOrderToRider.size < metrics.ordersReady) {
        await sleep(CONFIG.offerWaveDelayMs);
      }
    }

    console.log(
      `      Assigned: ${metrics.ordersAssigned} | Double-assignments: ${metrics.doubleAssignments}`,
    );

    // 5. Transition assigned orders PICKED_UP -> DELIVERED & snapshot surge
    console.log(
      '[5/5] Transitioning assigned orders PICKED_UP -> DELIVERED and querying surge zones ...',
    );
    await runWithConcurrency(
      assignments,
      CONFIG.concurrency,
      async ({ orderId, riderId }) => {
        const rider = riderById.get(riderId);
        if (!rider) return;
        try {
          const pickRes = await jsonRequest(`/api/orders/${orderId}/status`, {
            method: 'POST',
            token: rider.token,
            body: { status: 'PICKED_UP' },
          });
          if (!pickRes.ok) return;

          const delRes = await jsonRequest(`/api/orders/${orderId}/status`, {
            method: 'POST',
            token: rider.token,
            body: { status: 'DELIVERED' },
          });
          if (delRes.ok) {
            metrics.ordersDelivered += 1;
          }
        } catch {
          metrics.errors += 1;
        }
      },
    );

    try {
      const surgeRes = await jsonRequest('/api/ops/surge');
      if (surgeRes.ok && Array.isArray(surgeRes.json?.zones)) {
        totalSurgeZones = surgeRes.json.zones.length;
        activeSurgeZones = surgeRes.json.zones.filter(
          (z) => z.surge_active || z.demand_ratio > (surgeRes.json.threshold_ratio ?? 1.5),
        ).length;
      }
    } catch {
      // non-fatal
    }
  } finally {
    await pingController.stop();
  }

  const pingMetrics = pingController.getMetrics();
  const createStats = computeStats(metrics.createLatencies);
  const webhookStats = computeStats(metrics.webhookLatencies);
  const readyStats = computeStats(metrics.readyLatencies);
  const acceptStats = computeStats(metrics.acceptLatencies);
  const durationSec = ((Date.now() - startedAt) / 1000).toFixed(2);

  console.log('\n==================== TOMATO SIMULATION SCORECARD ====================');
  console.log(`Elapsed time            : ${durationSec} s`);
  console.log(`Orders created          : ${metrics.ordersCreated} / ${CONFIG.orders}`);
  console.log(`Orders paid (webhook)   : ${metrics.ordersPaid}`);
  console.log(`Orders marked READY     : ${metrics.ordersReady}`);
  console.log(`Orders assigned         : ${metrics.ordersAssigned}`);
  console.log(`Orders delivered        : ${metrics.ordersDelivered}`);
  console.log(
    `Double-assignments      : ${metrics.doubleAssignments} ${metrics.doubleAssignments === 0 ? '(PASS)' : '(FAIL)'}`,
  );
  console.log('---------------------------------------------------------------------');
  console.log(
    `Create order latency    : avg ${formatMs(createStats.avg)} | p50 ${formatMs(createStats.p50)} | p95 ${formatMs(createStats.p95)}`,
  );
  console.log(
    `Payment webhook latency : avg ${formatMs(webhookStats.avg)} | p50 ${formatMs(webhookStats.p50)} | p95 ${formatMs(webhookStats.p95)}`,
  );
  console.log(
    `READY dispatch latency  : avg ${formatMs(readyStats.avg)} | p50 ${formatMs(readyStats.p50)} | p95 ${formatMs(readyStats.p95)}`,
  );
  console.log(
    `Offer accept latency    : avg ${formatMs(acceptStats.avg)} | p50 ${formatMs(acceptStats.p50)} | p95 ${formatMs(acceptStats.p95)}`,
  );
  console.log('---------------------------------------------------------------------');
  console.log(
    `Location pings sent     : ${pingMetrics.pingsSent} (errors: ${pingMetrics.pingErrors}) | avg ${formatMs(pingMetrics.stats.avg)}`,
  );
  console.log(
    `Active surge zones      : ${activeSurgeZones} (tracked zones: ${totalSurgeZones})`,
  );
  console.log(`Request errors          : ${metrics.errors}`);
  console.log('=====================================================================\n');

  if (metrics.doubleAssignments > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[simulate] Fatal error:', err.message);
  process.exit(1);
});
