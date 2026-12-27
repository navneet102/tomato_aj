# Tomato Dispatch Backend

A real-time food delivery dispatch backend built with **Node.js (Express)**, **PostgreSQL**, **Redis (Geo, Pub/Sub, ZSET)**, **BullMQ**, **Gemini AI Support (`@google/genai`)**, and a **Leaflet Ops Dashboard**.

Tomato handles idempotent order creation, HMAC-verified payment webhooks, atomic offer acceptance with strict concurrency guarantees, Redis-only high-frequency rider GPS ingestion, Server-Sent Events (SSE) live order tracking, route-aware 2-order batching, zone-based surge detection, role-aware sliding-window rate limiting, and grounded AI delay classification.

---

## 1. Overview & Architecture

```mermaid
flowchart TB
  subgraph Clients
    CUST["Customer App / SSE EventSource"]
    REST["Restaurant App"]
    RIDER["Rider App (5s GPS pings)"]
    OPS["Ops Dashboard (/dashboard)"]
  end

  subgraph API["Express API (src/app.js, src/server.js)"]
    RAW["Raw Body Parser\n/api/payments/webhook"]
    RL["Role-Aware ZSET Rate Limiter\n(src/middleware/rateLimiter.js)"]
    ROUTES["REST & SSE Routes\norders · payments · riders · support · ops · eval"]
    SWEEP["Offline Rider Sweeper\n(every 5s, evicts silent > 60s)"]
  end

  subgraph Workers["Async Dispatch (src/services/dispatchQueue.js)"]
    BULL["BullMQ Queue & Worker\n(radius expansion, offer expiry, batching)"]
  end

  subgraph Storage["Data & Messaging Layer"]
    PG[("PostgreSQL 16\nusers · restaurants · riders · orders\noffers · order_events · payment_webhooks\nidempotency_keys")]
    REDIS[("Redis 7\nGEO: riders:geo\nZSET: riders:last_seen · rl:*\nHASH: rider:meta:* · surge:zone:*\nSET: rider:active_orders:* · surge:zones\nPub/Sub: order:track:*")]
  end

  AI["Google Gemini (@google/genai)\nTool-calling over live DB/Redis"]

  CUST -->|HTTPS / SSE| RL
  REST -->|HTTPS| RL
  OPS -->|GET /api/ops/surge + SSE| RL
  RIDER -->|POST /api/riders/:id/location| ROUTES
  RAW --> ROUTES
  RL --> ROUTES

  ROUTES <--> PG
  ROUTES <--> REDIS
  ROUTES -->|enqueue on READY| BULL
  BULL <--> REDIS
  BULL <--> PG
  SWEEP -->|ZRANGEBYSCORE / ZREM| REDIS
  ROUTES <--> AI
```

### Repository Layout

| Path | Responsibility |
| --- | --- |
| `src/server.js` | Entrypoint: initializes DB/Redis, starts BullMQ worker and offline rider sweeper |
| `src/app.js` | Express app setup, raw-body webhook mount, rate limiter, Swagger UI, static dashboard |
| `src/config/index.js` | Environment variable loading and defaults |
| `src/db/migrations/001_initial_schema.sql` | PostgreSQL schema, indexes, `chk_rider_capacity`, and unique pending offer index |
| `src/db/migrate.js` | Idempotent SQL migration runner |
| `src/middleware/auth.js` | JWT authentication and role-based access control |
| `src/middleware/rateLimiter.js` | Role-aware Redis ZSET sliding-window rate limiter |
| `src/middleware/validate.js` | Zod request validation (`body`, `params`, `query`) |
| `src/middleware/errorHandler.js` | Unified JSON error formatting (`AppError`, Zod, 404, 500) |
| `src/routes/*.js` | Route handlers (`eval`, `orders`, `payments`, `riders`, `support`, `ops`) |
| `src/services/acceptOfferService.js` | Transactional offer acceptance with deterministic lock ordering |
| `src/services/batchingService.js` | Route-aware 2-order batching detour calculation and candidate scoring |
| `src/services/dispatchQueue.js` | BullMQ dispatch & offer-expiry worker |
| `src/services/locationService.js` | Single-pipeline Redis GPS writes, geo search, and offline sweeper |
| `src/services/etaService.js` | Leg-aware live ETA calculation using EWMA rider speed |
| `src/services/surgeService.js` | ~1.1 km grid-cell surge tracking and multiplier calculation |
| `src/services/delayClassifier.js` | Deterministic 5-state delay classifier |
| `src/services/supportService.js` | Grounded Gemini AI support agent with live tools and fallback |
| `src/utils/webhookSignature.js` | HMAC-SHA256 `X-Signature` parsing and constant-time verification |
| `src/docs/openapi.js` | OpenAPI 3 specification served at `/docs` and `/docs/openapi.json` |
| `public/dashboard/index.html` | Leaflet Ops Dashboard served at `/dashboard` |
| `scripts/simulate.js` | End-to-end 200-order / 100-rider load simulator |
| `tests/unit.test.js` | Unit tests for core services and utilities |
| `tests/concurrency.integration.test.js` | Integration tests for concurrent offer acceptance and idempotency |

---

## 2. Quick Start

### Prerequisites

- **Node.js** `>= 20.0.0`
- **Docker** & **Docker Compose** (or local PostgreSQL 16 + Redis 7)

### Run Locally (Recommended for Development)

```bash
# 1. Start PostgreSQL and Redis
docker compose up -d postgres redis

# 2. Configure environment
cp .env.example .env

# 3. Install dependencies
npm install

# 4. Run database migrations
npm run migrate

# 5. Start the API + dispatch worker + offline sweeper
npm run dev      # watch mode (node --watch src/server.js)
# or
npm start        # production mode (node src/server.js)
```

### Run Everything with Docker Compose

```bash
docker compose up --build
```

### Built-in URLs

- **Health Check:** `http://localhost:3000/health`
- **Swagger UI:** `http://localhost:3000/docs`
- **OpenAPI Spec:** `http://localhost:3000/docs/openapi.json`
- **Ops Dashboard (Leaflet):** `http://localhost:3000/dashboard`

---

## 3. Environment Variables Reference

All variables match `.env.example`:

| Variable | Default (`.env.example`) | Required | Description |
| --- | --- | --- | --- |
| `PORT` | `3000` | No | HTTP port for the Express server |
| `NODE_ENV` | `development` | No | Runtime environment (`development`, `production`, `test`) |
| `DATABASE_URL` | `postgres://tomato:tomato@localhost:5432/tomato` | Yes | PostgreSQL connection string |
| `REDIS_URL` | `redis://localhost:6379` | Yes | Redis connection string (used for Geo, Pub/Sub, ZSET, BullMQ) |
| `JWT_SECRET` | `tomato_dev_jwt_secret_change_me` | Yes | Secret for signing and verifying JWT bearer tokens |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | Yes | Shared secret for HMAC-SHA256 `X-Signature` verification |
| `ENABLE_EVAL_HOOKS` | `true` | No | Enables `POST /api/eval/actors` when `true` (returns `404` otherwise) |
| `GEMINI_API_KEY` | *(empty)* | No | Google Gemini API key; when unset, support falls back to deterministic grounded answers |
| `GEMINI_MODEL` | `gemini-2.5-flash` | No | Gemini model name passed to `@google/genai` |

---

## 4. Complete API Contract Reference

### Endpoints Overview

| Method & Path | Auth Role | Required Headers | Description |
| --- | --- | --- | --- |
| `GET /health` | Public | — | Liveness check (`{ status: "ok", service: "tomato-dispatch" }`) |
| `GET /docs` | Public | — | Swagger UI (`GET /docs/openapi.json` for raw spec) |
| `POST /api/eval/actors` | Public (if `ENABLE_EVAL_HOOKS=true`) | — | Seed test riders, restaurants, customers, and JWTs |
| `POST /api/orders` | `customer`, `admin` | `Authorization`, `Idempotency-Key` | Create an order idempotently |
| `GET /api/orders/:id` | `customer`, `restaurant`, `rider`, `admin` (scoped) | `Authorization` | Fetch order details + live ETA if rider assigned |
| `POST /api/orders/:id/status` | Role-scoped (see below) | `Authorization` | Transition order status through the state machine |
| `GET /api/orders/:id/track` | `customer`, `restaurant`, `rider`, `admin` (scoped) | `Authorization` or `?token=<jwt>` | Server-Sent Events (SSE) live tracking stream |
| `POST /api/payments/webhook` | Public (HMAC-verified) | `X-Signature: t=<unix>,v1=<hex>` | Process payment result (`payment.succeeded` / `payment.failed`) |
| `POST /api/riders/:id/location` | `rider` (self), `admin` | `Authorization` | High-frequency GPS ping (Redis pipeline only) |
| `GET /api/riders/:id/offers` | `rider` (self), `admin` | `Authorization` | List active unexpired `PENDING` offers for a rider |
| `POST /api/riders/:id/offers/:offerId/accept` | `rider` (self), `admin` | `Authorization` | Atomically accept a dispatch offer |
| `POST /api/support/ask` | `customer`, `restaurant`, `rider`, `admin` (scoped) | `Authorization` | Grounded AI support Q&A with delay classification |
| `GET /api/ops/surge` | Public | — | Current zone-based surge metrics sorted by `demand_ratio` |

---

### Unified Error Format

All errors return a consistent JSON structure from `src/middleware/errorHandler.js`:

```json
{
  "error": {
    "code": "OFFER_EXPIRED",
    "message": "Offer is no longer active or has expired",
    "details": {}
  }
}
```

Common error codes: `MISSING_IDEMPOTENCY_KEY` (`400`), `IDEMPOTENCY_CONFLICT` (`409`), `INVALID_SIGNATURE_HEADER` (`401`), `STALE_WEBHOOK_TIMESTAMP` (`401`), `INVALID_SIGNATURE` (`401`), `OFFER_EXPIRED` (`409`), `ORDER_ALREADY_ASSIGNED` (`409`), `ORDER_NOT_READY` (`409`), `RIDER_AT_CAPACITY` (`409`), `RATE_LIMIT_EXCEEDED` (`429`).

---

### Detailed Endpoint Examples

#### `GET /health`

```json
{
  "status": "ok",
  "service": "tomato-dispatch"
}
```

#### `POST /api/eval/actors`

Seeds test actors in PostgreSQL and pre-populates Redis `riders:geo` / `riders:last_seen`.

Request:
```json
{
  "riders": 2,
  "restaurants": 1,
  "customers": 1,
  "near": { "lat": 28.6139, "lng": 77.209 },
  "rider_capacity": 2
}
```

Response (`201 Created`):
```json
{
  "riders": [{ "id": "<uuid>", "token": "<jwt>", "capacity": 2 }],
  "restaurants": [{ "id": "<uuid>", "token": "<jwt>" }],
  "customers": [{ "id": "<uuid>", "token": "<jwt>" }]
}
```

#### `POST /api/orders`

Requires `Idempotency-Key` header. Replaying the same key with the same payload returns the original response; reusing it with a different payload returns `409 IDEMPOTENCY_CONFLICT`.

Request:
```json
{
  "restaurant_id": "<uuid>",
  "items": [{ "name": "Butter Chicken", "qty": 1, "price": 320 }],
  "total": 320,
  "dropoff_lat": 28.6215,
  "dropoff_lng": 77.2145
}
```
*(Alternatively pass `"dropoff": { "lat": 28.6215, "lng": 77.2145 }`.)*

Response (`201 Created`):
```json
{
  "id": "<uuid>",
  "customer_id": "<uuid>",
  "restaurant_id": "<uuid>",
  "rider_id": null,
  "status": "PLACED",
  "payment_status": "PENDING",
  "items": [{ "name": "Butter Chicken", "qty": 1, "price": 320 }],
  "total": 320,
  "dropoff_lat": 28.6215,
  "dropoff_lng": 77.2145,
  "eta_seconds": null,
  "batched_order_ids": [],
  "stop_sequence": 1,
  "surge_multiplier": 1
}
```

#### `GET /api/orders/:id`

Returns the order object above, enriched with live Redis-computed `eta_seconds` when `rider_id` is assigned.

#### `POST /api/orders/:id/status`

Allowed transitions per role:
- **customer:** `-> CANCELLED` (before pickup)
- **restaurant:** `PLACED -> ACCEPTED`, `ACCEPTED -> READY` (triggers BullMQ dispatch), `-> CANCELLED`
- **rider:** `READY -> PICKED_UP`, `PICKED_UP -> DELIVERED` (decrements `active_orders` and removes order from `rider:active_orders:<id>`)
- **admin:** any valid state machine transition

Request:
```json
{
  "status": "READY",
  "reason": "Packed and waiting at counter"
}
```

#### `POST /api/payments/webhook`

Mounted with `express.raw({ type: 'application/json', limit: '1mb' })` **before** `express.json()`.

**HMAC-SHA256 Verification Formula (`src/utils/webhookSignature.js`):**

```text
signed_payload = "<unix_timestamp>." + raw_request_body_bytes
v1             = hex(HMAC-SHA256(WEBHOOK_SECRET, signed_payload))
X-Signature    = t=<unix_timestamp>,v1=<v1>
```

- Timestamp tolerance: **±300 seconds (5 minutes)**.
- Signature comparison: constant-time `crypto.timingSafeEqual`.
- Deduplication: `INSERT INTO payment_webhooks ... ON CONFLICT (id) DO NOTHING`.

Request body:
```json
{
  "id": "evt_pay_001",
  "type": "payment.succeeded",
  "data": {
    "order_id": "<uuid>",
    "amount": 320
  }
}
```

Response (`200 OK`):
```json
{
  "received": true,
  "duplicate": false,
  "webhook_id": "evt_pay_001",
  "order_id": "<uuid>",
  "payment_status": "SUCCEEDED"
}
```

Example using Node.js:
```js
import crypto from 'node:crypto';

const secret = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const body = JSON.stringify({
  id: 'evt_pay_001',
  type: 'payment.succeeded',
  data: { order_id: '<ORDER_UUID>', amount: 320 },
});
const t = Math.floor(Date.now() / 1000);
const v1 = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');

const res = await fetch('http://localhost:3000/api/payments/webhook', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Signature': `t=${t},v1=${v1}`,
  },
  body,
});
console.log(res.status, await res.json());
```

Example using `curl` + `openssl`:
```bash
BODY='{"id":"evt_pay_001","type":"payment.succeeded","data":{"order_id":"<ORDER_UUID>","amount":320}}'
T=$(date +%s)
V1=$(printf '%s.%s' "$T" "$BODY" | openssl dgst -sha256 -hmac "whsec_aiopen_r2_test" -hex | awk '{print $2}')

curl -X POST http://localhost:3000/api/payments/webhook \
  -H "Content-Type: application/json" \
  -H "X-Signature: t=${T},v1=${V1}" \
  -d "$BODY"
```

#### `POST /api/riders/:id/location`

Request:
```json
{
  "lat": 28.6145,
  "lng": 77.2098,
  "timestamp": 1735318000
}
```
*(Optional `timestamp` accepts Unix seconds or milliseconds.)*

Response (`200 OK`):
```json
{
  "ok": true,
  "rider_id": "<uuid>",
  "lat": 28.6145,
  "lng": 77.2098,
  "ts": 1735318000,
  "ewma_speed_kmh": 24.5,
  "published_orders": 1
}
```

#### `GET /api/riders/:id/offers`

Response (`200 OK`):
```json
{
  "offers": [
    { "offer_id": "<uuid>", "order_id": "<uuid>" }
  ]
}
```

#### `POST /api/riders/:id/offers/:offerId/accept`

Response (`200 OK`):
```json
{
  "order_id": "<uuid>",
  "offer_id": "<uuid>",
  "rider_id": "<uuid>",
  "status": "ACCEPTED",
  "active_orders": 1,
  "batched_order_ids": [],
  "stop_sequence": 1
}
```

#### `POST /api/support/ask`

Request:
```json
{
  "order_id": "<uuid>",
  "question": "Why is my order taking so long?"
}
```

Response (`200 OK`):
```json
{
  "order_id": "<uuid>",
  "delay_reason": "KITCHEN_DELAY",
  "answer": "...",
  "facts": { ... }
}
```

**Deterministic 5-State Delay Classifications (`src/services/delayClassifier.js`):**

| Classification | Condition | Threshold |
| --- | --- | --- |
| `PAYMENT_PENDING` | `status === 'PLACED'` and `payment_status !== 'SUCCEEDED'` | Immediate |
| `KITCHEN_DELAY` | `status === 'ACCEPTED'` longer than threshold | `> 1200s` (20 min) |
| `DISPATCH_DELAY` | `status === 'READY'`, `rider_id IS NULL`, longer than threshold | `> 180s` (3 min) |
| `RIDER_TRANSIT_DELAY` | `status === 'PICKED_UP'` elapsed time or live ETA exceeds threshold | `> 1500s` (25 min) |
| `ON_TIME` | All other active, `DELIVERED`, or `CANCELLED` orders | — |

#### `GET /api/ops/surge`

Response (`200 OK`):
```json
{
  "generated_at": "2026-12-27T16:45:00.000Z",
  "threshold_ratio": 1.5,
  "zones": [
    {
      "zone_id": "2861_7720",
      "center": { "lat": 28.615, "lng": 77.205 },
      "waiting_orders": 5,
      "available_riders": 2,
      "demand_ratio": 2.5,
      "surge_active": true,
      "surge_multiplier": 1.25,
      "initial_radius_km": 5,
      "prefer_batching": true
    }
  ]
}
```

---

## 5. Live Order Tracking (SSE) Guide

`GET /api/orders/:id/track` streams real-time order state and rider GPS updates over Server-Sent Events backed by Redis Pub/Sub (`order:track:<orderId>`).

- **Authentication:** Accepts standard `Authorization: Bearer <jwt>` **or** `?token=<jwt>` query param (for browser `EventSource`, which cannot send custom headers).
- **Initial `snapshot` event:** Immediately sends current order state, `eta_seconds`, `batched_order_ids`, `stop_sequence`, and last known `rider_location`.
- **Live `location` events:** Triggered by rider GPS pings; includes recalculated leg-aware `eta_seconds` and EWMA `speed_kmh`.
- **Live `status` events:** Triggered by order status changes, offer acceptance, and batch updates.
- **Keepalive & cleanup:** Emits `: keepalive` comments every `20s`. On client `close`, the server clears the interval, unsubscribes, and closes the dedicated Redis subscriber connection cleanly.

### Using `curl -N`

```bash
curl -N "http://localhost:3000/api/orders/<ORDER_UUID>/track?token=<JWT>"
```

Example stream output:
```text
event: snapshot
data: {"id":"<ORDER_UUID>","status":"READY","total":320,"rider_id":"<RIDER_UUID>","eta_seconds":420,"batched_order_ids":[],"stop_sequence":1,"rider_location":{"lat":28.6145,"lng":77.2098},"timestamp":1735318000}

event: location
data: {"type":"location","order_id":"<ORDER_UUID>","rider_id":"<RIDER_UUID>","lat":28.6152,"lng":77.2104,"speed_kmh":24.5,"eta_seconds":385,"ts":1735318005}

event: status
data: {"type":"status","order_id":"<ORDER_UUID>","status":"PICKED_UP","previous_status":"READY","rider_id":"<RIDER_UUID>","reason":null,"ts":1735318012}

: keepalive
```

### Using Browser `EventSource`

```js
const url = `/api/orders/${orderId}/track?token=${encodeURIComponent(jwt)}`;
const source = new EventSource(url);

source.addEventListener('snapshot', (e) => {
  const snapshot = JSON.parse(e.data);
  console.log('Initial snapshot:', snapshot);
});

source.addEventListener('location', (e) => {
  const ping = JSON.parse(e.data);
  console.log(`Rider at ${ping.lat}, ${ping.lng} — ETA ${ping.eta_seconds}s`);
});

source.addEventListener('status', (e) => {
  const update = JSON.parse(e.data);
  console.log('Status changed:', update.status);
  if (update.status === 'DELIVERED' || update.status === 'CANCELLED') {
    source.close();
  }
});
```

---

## 6. Bonus Features Summary

### 1. Route-Aware 2-Order Batching (`src/services/batchingService.js`)
- Evaluates riders who already carry 1 active order (`active_orders < capacity` and `< MAX_BATCH_SIZE = 2`).
- Computes the optimal multi-stop Haversine route across candidate pickup/dropoff permutations (handling both pre-pickup and already `PICKED_UP` existing orders).
- Batches the order only when **`detour_km < 1.5` km**.
- Persists `batched_order_ids` (`UUID[]`) and `stop_sequence` (`1` or `2`) on both partner orders inside the acceptance transaction and publishes `status` updates on both tracking channels.

### 2. Zone-Based Surge Detection (`src/services/surgeService.js`)
- Partitions the map into **~1.1 km grid cells** (`0.01° × 0.01°`) stored in Redis (`surge:zone:<latIdx>_<lngIdx>` with 600s TTL, indexed in `surge:zones`).
- Tracks `demand_ratio = waiting_orders / available_riders` (counting online riders within 1.5 km via Redis Geo).
- When **`demand_ratio > 1.5`**, surge activates: `surge_multiplier` scales from `1.25` up to `2.0`, initial dispatch search radius expands from `2 km` → `5 km`, and candidate scoring favors batching (`prefer_batching: true`).
- Exposed live at `GET /api/ops/surge` and rendered on the Leaflet Ops Dashboard (`/dashboard`).

### 3. Role-Aware Redis ZSET Sliding-Window Rate Limiter (`src/middleware/rateLimiter.js`)
- Uses a Redis pipeline (`ZREMRANGEBYSCORE`, `ZADD`, `ZCARD`, `PEXPIRE`) over a 60-second sliding window keyed by `rl:<role>:<id>`.
- Per-minute limits: `customer: 60`, `restaurant: 120`, `rider: 180`, `admin: 600`, `anonymous: 60`.
- Emits `X-RateLimit-Limit` and `X-RateLimit-Remaining`; returns `429 RATE_LIMIT_EXCEEDED` with `Retry-After` when exceeded. Fails open if Redis is temporarily unavailable.
- **Exempt paths (and why):**
  - `/api/eval/*` — load simulators and graders seed actors in bursts.
  - `/api/payments/webhook` — payment providers retry/burst webhooks; throttling risks dropped payment state transitions.
  - `/api/riders/:id/location` — high-frequency 5s GPS pings from fleets must never be blocked.
  - `/health`, `/docs`, `/dashboard` — observability, docs, and static assets.

---

## 7. Running Tests & 200-Order / 100-Rider Load Simulator

### Automated Tests (Vitest)

```bash
npm test
```

Runs:
- `tests/unit.test.js` — webhook signatures, order state machine, delay classifier, batching detour, surge math, EWMA speed/ETA, sliding-window rate limiter.
- `tests/concurrency.integration.test.js` — concurrent offer acceptance races, post-timeout acceptance rejection, capacity guard, and idempotency checks (against live PostgreSQL + Redis).

### Load Simulator (`scripts/simulate.js`)

With the server running (`npm start`), run the full lifecycle load simulator:

```bash
npm run simulate
```

Or customize parameters via CLI flags (or matching uppercase env vars):

```bash
node scripts/simulate.js \
  --base-url http://localhost:3000 \
  --webhook-secret whsec_aiopen_r2_test \
  --riders 100 \
  --orders 200 \
  --restaurants 10 \
  --customers 40 \
  --rider-capacity 2 \
  --concurrency 20 \
  --ping-interval-ms 1500 \
  --offer-waves 12 \
  --offer-wave-delay-ms 700
```

Additional flags: `--center-lat` (default `28.6139`), `--center-lng` (default `77.209`).

**Scorecard Metrics Printed:**
- Elapsed time
- Orders created / paid (webhook) / marked `READY` / assigned / delivered
- **Double-assignments** (must be `0` — exits with code `1` on failure)
- Latency (`avg`, `p50`, `p95`) for: create order, payment webhook, `READY` dispatch, and offer accept
- Location pings sent (with error count and average latency)
- Active surge zones & tracked zones
- Total request errors

---

## 8. Architecture Walkthrough & Deep-Dive Notes

### Double-Assignment & Capacity Guard
Preventing two riders from accepting the same order—or one rider from exceeding capacity—relies on defense in depth inside `src/services/acceptOfferService.js` and `src/db/migrations/001_initial_schema.sql`:
1. **Deterministic lock ordering:** Every acceptance transaction acquires row-level `SELECT ... FOR UPDATE` locks in strict order: **`offers` → `orders` → `riders`**. Because every competing transaction locks rows in the same order, deadlocks are eliminated.
2. **Authoritative checks inside the transaction:**
   - `order.rider_id IS NULL` (otherwise `409 ORDER_ALREADY_ASSIGNED`).
   - `order.status === 'READY'` (otherwise `409 ORDER_NOT_READY`).
   - `rider.active_orders < rider.capacity` (otherwise `409 RIDER_AT_CAPACITY`).
3. **Database-level backstop:** `riders` enforces `CONSTRAINT chk_rider_capacity CHECK (active_orders <= capacity)`, and `offers` enforces a partial unique index `idx_offers_pending_unique` on `(order_id, rider_id) WHERE status = 'PENDING'`. Even if application logic had a bug, PostgreSQL refuses to commit an over-capacity assignment.

### Post-Timeout Offer Acceptance Race Protection
BullMQ delayed jobs for offer expiry are **eventually consistent**—under load or worker restarts, a job can fire seconds late. Relying solely on BullMQ would let a rider accept an expired offer in that window.

Instead, `acceptOfferAtomic` checks expiration directly inside the PostgreSQL transaction using the database clock:
```sql
SELECT *, (expires_at <= NOW()) AS is_expired
FROM offers
WHERE id = $1
FOR UPDATE
```
If `offer.status !== 'PENDING'`, `is_expired` is true, or `expires_at <= Date.now()`, the transaction rolls back and returns **`409 OFFER_EXPIRED`**.

### High-Frequency Location Write Scaling
A fleet sending GPS pings every 5 seconds would quickly saturate PostgreSQL write IOPS and bloat WAL/vacuuming. In `src/services/locationService.js`:
- **Zero PostgreSQL writes:** `POST /api/riders/:id/location` executes exclusively against Redis in a **single pipelined round-trip**:
  - `GEOADD riders:geo <lng> <lat> <riderId>` (spatial indexing for dispatch)
  - `ZADD riders:last_seen <ts> <riderId>` (heartbeat tracking)
  - `HSET rider:meta:<riderId>` + `EXPIRE` (latest coords, timestamp, EWMA speed)
  - `PUBLISH order:track:<orderId>` for each order in the Redis set `rider:active_orders:<riderId>` (fan-out to live SSE subscribers)
- **Offline Sweeper:** A background timer (`startOfflineSweeper`, every 5s) scans `riders:last_seen` via `ZRANGEBYSCORE` and removes riders silent for **> 60 seconds** from both `riders:geo` and `riders:last_seen`, ensuring dispatch never offers orders to stale riders.

### Raw-Buffer Webhook Security & Replay Protection
Signature verification must operate on the exact bytes received over the wire—re-serializing parsed JSON (`JSON.stringify(req.body)`) can alter key order or whitespace and break HMAC validation.
- `src/app.js` mounts `express.raw({ type: 'application/json', limit: '1mb' })` on `/api/payments/webhook` **before** the global `express.json()` middleware.
- `src/utils/webhookSignature.js` computes `HMAC-SHA256(secret, "<t>.<rawBody>")` and compares digests using **`crypto.timingSafeEqual`** to prevent timing side-channel attacks.
- Timestamps outside **±300 seconds (±5 min)** are rejected with `401 STALE_WEBHOOK_TIMESTAMP`.
- Duplicate webhook deliveries are safely ignored using PostgreSQL's `payment_webhooks.id` primary key (`INSERT ... ON CONFLICT (id) DO NOTHING`), returning `200 OK` with `{ received: true, duplicate: true }`.

### Grounded AI Support (`src/services/supportService.js`)
- Uses `@google/genai` with a strict system instruction and **live tool declarations**: `get_order_state`, `get_order_events`, `get_rider_eta`, and `classify_delay`.
- The model executes up to 3 tool-calling rounds against PostgreSQL and Redis and cannot invent statuses, ETAs, or events.
- Delay classification is always computed deterministically by `src/services/delayClassifier.js`.
- **Zero-hallucination fallback:** When `GEMINI_API_KEY` is unset (or Gemini is unreachable), the endpoint still returns a structured, factual answer built directly from the live DB/Redis facts and deterministic delay classification.

---

## 9. Test Logins & Feature Status

### Test Logins (Seeding Actors)

There are no hardcoded passwords. Generate test users and valid JWTs for all roles using `POST /api/eval/actors` (requires `ENABLE_EVAL_HOOKS=true`):

```bash
curl -X POST http://localhost:3000/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{
    "riders": 2,
    "restaurants": 1,
    "customers": 1,
    "near": { "lat": 28.6139, "lng": 77.2090 },
    "rider_capacity": 2
  }'
```

The response returns ready-to-use `id` and `token` (JWT) values for `riders`, `restaurants`, and `customers`. Pass them as `Authorization: Bearer <token>` on API calls (or `?token=<token>` on the SSE stream and `/dashboard`).

### Feature Status

| Feature | Status | Notes |
| --- | :---: | --- |
| Order API, strict state machine & `Idempotency-Key` | Done | `POST /api/orders`, `GET /api/orders/:id`, `POST /api/orders/:id/status` |
| Signed payment webhook (`HMAC-SHA256`, replay + dedup) | Done | Raw-buffer `express.raw()` mount + `crypto.timingSafeEqual` |
| Redis Geo GPS ingestion, heartbeat `ZSET` & 5s sweeper | Done | Zero Postgres writes on `POST /api/riders/:id/location` |
| BullMQ async dispatch & 30s delayed offer expiry | Done | Radius expansion `2 km -> 5 km -> 10 km` |
| Atomic offer acceptance & capacity guard | Done | `SELECT ... FOR UPDATE` (`offers -> orders -> riders`) + `CHECK` constraint |
| SSE live tracking + leg-aware EWMA ETA | Done | `GET /api/orders/:id/track` via Redis Pub/Sub |
| Grounded Gemini AI support + delay classifier | Done | Live DB/Redis tool calls + deterministic fallback |
| Route-aware 2-order batching (`detour < 1.5 km`) | Done | Exposes `batched_order_ids` and `stop_sequence` |
| Zone-based surge detection (~1.1 km grid cells) | Done | `GET /api/ops/surge` + radius expansion & batch preference |
| Role-aware Redis ZSET sliding-window rate limiter | Done | Exempts `/api/eval/*`, `/api/payments/webhook`, `/api/riders/:id/location` |
| OpenAPI docs (`/docs`) & Leaflet ops dashboard (`/dashboard`) | Done | Served from same Express app |
| Vitest unit & concurrency tests + load simulator | Done | `npm test` and `npm run simulate` |

---

## 10. AI Usage Log

- **Development assistance:** Used an AI coding assistant (Antigravity / Gemini) to help scaffold the Express/ESM structure, write SQL migrations, draft Vitest tests, build the Leaflet dashboard HTML, and polish `README.md` / `ARCHITECTURE.md`. All architecture choices, locking logic, routes, and edge cases were reviewed and tested.
- **Runtime AI:** `POST /api/support/ask` uses `@google/genai` (`gemini-2.5-flash`) with grounded function calling (`get_order_state`, `get_order_events`, `get_rider_eta`, `classify_delay`) and falls back deterministically when `GEMINI_API_KEY` is not set.
