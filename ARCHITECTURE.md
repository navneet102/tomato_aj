# Tomato — Architecture

This document explains how the Tomato real-time food delivery dispatch backend is structured, how data flows through PostgreSQL and Redis, and how the concurrency, timeout, and scaling invariants are enforced.

## High-Level Components

All runtime components run inside a single modular Node.js ESM deployable (`src/server.js`):

- **Express API (`src/app.js`)**: Handles REST endpoints, Swagger UI (`/docs`), raw-body payment webhooks (`/api/payments/webhook`), SSE order tracking (`/api/orders/:id/track`), and the static Leaflet ops dashboard (`/dashboard`).
- **BullMQ Dispatch Worker (`src/services/dispatchQueue.js`)**: Consumes asynchronous `dispatch_order` and delayed `expire_offer` jobs from Redis so `POST /api/orders/:id/status` (`READY`) returns HTTP 200 immediately.
- **Offline Rider Sweeper (`src/services/locationService.js`)**: Runs every 5 seconds in the background, evicting riders from `riders:geo` and `riders:last_seen` whose last heartbeat is older than 60 seconds.
- **PostgreSQL (`src/db/`)**: Source of truth for users, restaurants, riders, orders, offers, order events, payment webhooks, and idempotency keys.
- **Redis (`src/redis/client.js`)**: Handles high-frequency geospatial location updates, rider heartbeats, EWMA speed metadata, active-order sets, Pub/Sub tracking streams, BullMQ queues, surge zone counters, and sliding-window rate limits.

```text
  Client / Rider / Restaurant / Webhook
                  |
                  v
    Express API (src/app.js)
      |-- POST /api/payments/webhook  (express.raw BEFORE express.json)
      |-- Rate Limiter                (Redis ZSET, exempts eval/webhook/location)
      |-- /api/orders                 (State machine, idempotency, SSE track)
      |-- /api/riders                 (Redis-only GPS pings, offers, atomic accept)
      |-- /api/support/ask            (Gemini tool calls + grounded fallback)
      |-- /api/ops/surge              (1.1 km grid cell surge status)
      |-- /api/eval/actors            (Gated by ENABLE_EVAL_HOOKS=true)
      |-- /docs                       (OpenAPI 3.0 Swagger UI)
      |-- /dashboard                  (Static Leaflet ops map)
                  |
         +--------+--------+
         |                 |
         v                 v
    PostgreSQL           Redis
  (ACID + locks)   (GEO, ZSET, Pub/Sub, BullMQ)
                         |
              +----------+----------+
              |                     |
              v                     v
      BullMQ Worker          Offline Sweeper
   (dispatch + 30s TTL)     (5s tick, >60s evict)
```

## Core Design Decisions & Invariants

### 1. Zero Double-Assignment & Rider Capacity Guard

Inside `POST /api/riders/:id/offers/:offerId/accept` (`src/services/acceptOfferService.js`), a dedicated PostgreSQL client transaction (`BEGIN` ... `COMMIT`/`ROLLBACK`) locks rows in a **deterministic order** to prevent deadlocks:

1. `offers` (`SELECT ..., (expires_at <= NOW()) AS is_expired FROM offers WHERE id = $1 FOR UPDATE`)
2. `orders` (`SELECT * FROM orders WHERE id = $1 FOR UPDATE`)
3. `riders` (`SELECT * FROM riders WHERE id = $1 FOR UPDATE`)

Before mutating state, the transaction verifies:
- `offer.rider_id === riderId` (ownership)
- `offer.status === 'PENDING'` and `!offer.is_expired`
- `order.rider_id === null` and `order.status === 'READY'`
- `rider.active_orders < rider.capacity`

If valid, it marks the offer `ACCEPTED`, rejects sibling `PENDING` offers for the same order, assigns `orders.rider_id`, increments `riders.active_orders`, and appends an `order_events` audit entry. At the database schema level (`src/db/migrations/001_initial_schema.sql`), `CONSTRAINT chk_rider_capacity CHECK (active_orders <= capacity)` acts as the final safety net, and the partial unique index `idx_offers_pending_unique` prevents duplicate active offers for the same `(order_id, rider_id)`.

### 2. Post-Timeout Offer Acceptance Race Protection

BullMQ delayed jobs (`delay: 30000`) are best-effort timers under load — a delayed `expire_offer` job can fire a few milliseconds late. The accept transaction therefore checks `expires_at <= NOW()` directly using PostgreSQL's clock rather than trusting queue state alone. Late accepts always fail with `409 OFFER_EXPIRED`.

When `expire_offer` executes and finds an offer still `PENDING`, it atomically marks the offer `EXPIRED`, appends the rider to `orders.tried_riders`, expands `dispatch_radius_km` (`2 km -> 5 km -> 10 km`), and re-enqueues `dispatch_order`.

### 3. High-Frequency Location Scaling (Zero Postgres Writes)

Rider GPS pings (`POST /api/riders/:id/location`) never touch PostgreSQL. Each ping runs in `src/services/locationService.js`:

1. Reads previous `rider:meta:<riderId>` and `SMEMBERS rider:active_orders:<riderId>` from Redis.
2. Updates EWMA speed (`alpha = 0.3`, clamped to `10–40 km/h`).
3. Executes a single Redis pipeline:
   - `GEOADD riders:geo <lng> <lat> <riderId>`
   - `ZADD riders:last_seen <epochSec> <riderId>`
   - `HSET rider:meta:<riderId> lat ... lng ... ts ... ewma_speed_kmh ...`
   - `EXPIRE rider:meta:<riderId> 3600`
   - `PUBLISH order:track:<orderId> <json>` for each active order assigned to the rider

Dispatch queries (`GEOSEARCH`) filter candidates against `riders:last_seen > now - 60`, and the 5-second background sweeper removes stale riders so offline riders are never offered orders.

### 4. Payment Webhook Security & Order State Machine

`POST /api/payments/webhook` is mounted with `express.raw({ type: 'application/json' })` **before** `express.json()` so HMAC-SHA256 verification runs against the exact raw request bytes:

- Signature format: `X-Signature: t=<unix_seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw_body>")>`
- Comparison uses `crypto.timingSafeEqual` (length-guarded) in `src/utils/webhookSignature.js`.
- Timestamps older/newer than ±300 seconds are rejected (`STALE_WEBHOOK_TIMESTAMP`).
- Duplicate deliveries are ignored via `INSERT INTO payment_webhooks ... ON CONFLICT (id) DO NOTHING RETURNING id`.

The order state machine (`src/services/orderStateMachine.js`) strictly enforces:
`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`
- `PLACED -> ACCEPTED` is blocked (`409 PAYMENT_REQUIRED`) until `payment_status === 'SUCCEEDED'`.
- `CANCELLED` is allowed only before `PICKED_UP` (`409 CANNOT_CANCEL_AFTER_PICKUP`).
- `POST /api/orders` enforces idempotency using `Idempotency-Key` + canonical SHA-256 request payload hashing (`409 IDEMPOTENCY_CONFLICT` on mismatched payload).

### 5. Live SSE Tracking & Leg-Aware ETA

`GET /api/orders/:id/track` emits an immediate `snapshot` event on connect, then opens a dedicated `ioredis` subscriber on `order:track:<orderId>`. It supports both `Authorization: Bearer <jwt>` and `?token=<jwt>` for browser `EventSource` clients. Every 20 seconds it sends a `: keepalive` comment, and on `req.on('close')` it clears the timer, unsubscribes, and closes the Redis subscriber cleanly.

ETA (`src/services/etaService.js`) uses `haversineKm * 1.35` (urban road factor) divided by the rider's clamped EWMA speed (`10–40 km/h`):
- `PLACED` / `ACCEPTED`: prep buffer + pickup buffer + restaurant → customer
- `READY`: rider → restaurant + pickup buffer + restaurant → customer
- `PICKED_UP`: rider → customer

### 6. Route Batching, Surge Detection & Rate Limiting

- **2-Order Route Batching (`src/services/batchingService.js`)**: Active riders with `active_orders < capacity` are evaluated for valid pickup/dropoff permutations. If `detour_km < 1.5`, the rider is eligible for batching; acceptance updates `batched_order_ids` and `stop_sequence` (`1` / `2`) on both orders and publishes SSE updates.
- **Zone-Based Surge (`src/services/surgeService.js`)**: Orders are grouped into ~1.1 km (`0.01°`) Redis grid cells. When `waiting_orders / available_riders > 1.5`, dispatch activates surge mode (`initial_radius_km = 5`, `preferBatching = true`, `surge_multiplier` capped at `2.0`), exposed at `GET /api/ops/surge`.
- **Sliding-Window Rate Limiter (`src/middleware/rateLimiter.js`)**: Redis ZSET per-role limits (`customer: 60`, `restaurant: 120`, `rider: 180`, `admin: 600` per 60s) returning `429` with `Retry-After` and `X-RateLimit-Remaining`. `/api/eval/*`, `/api/payments/webhook`, `/api/riders/:id/location`, `/health`, `/docs`, and `/dashboard` are exempt so automated stress tests and GPS pings are never throttled.

### 7. Grounded AI Support (`POST /api/support/ask`)

`src/services/supportService.js` provides Gemini (`@google/genai`) with live tool functions (`get_order_state`, `get_order_events`, `get_rider_eta`, `classify_delay`) and a strict system prompt prohibiting invented statuses. Delay reasons (`PAYMENT_PENDING`, `KITCHEN_DELAY`, `DISPATCH_DELAY`, `RIDER_TRANSIT_DELAY`, `ON_TIME`) are computed deterministically by `src/services/delayClassifier.js`. When `GEMINI_API_KEY` is unset or the API fails, a deterministic grounded fallback answers directly from live DB/Redis facts.

## Data Model

### PostgreSQL Tables (`src/db/migrations/001_initial_schema.sql`)

| Table | Key Columns | Constraints & Indexes |
| --- | --- | --- |
| `users` | `id (UUID PK)`, `email (UNIQUE)`, `name`, `role`, `password_hash` | `role IN ('customer','restaurant','rider','admin')` |
| `restaurants` | `id (UUID PK)`, `owner_user_id (FK -> users)`, `name`, `lat`, `lng` | Coordinates used for geo dispatch & ETA |
| `riders` | `id (UUID PK)`, `user_id (FK -> users)`, `capacity`, `active_orders`, `is_available` | `CONSTRAINT chk_rider_capacity CHECK (active_orders <= capacity)` |
| `orders` | `id (UUID PK)`, `customer_id`, `restaurant_id`, `rider_id`, `status`, `payment_status`, `total`, `dropoff_lat/lng`, `eta_seconds`, `batched_order_ids (UUID[])`, `stop_sequence`, `surge_multiplier`, `tried_riders (UUID[])`, `dispatch_radius_km` | Indexed on `status` and `rider_id` |
| `offers` | `id (UUID PK)`, `order_id (FK)`, `rider_id (FK)`, `status`, `expires_at`, `detour_km`, `responded_at` | Partial unique index `idx_offers_pending_unique (order_id, rider_id) WHERE status = 'PENDING'` |
| `order_events` | `id (BIGSERIAL PK)`, `order_id (FK)`, `event_type`, `actor_id`, `actor_role`, `from_status`, `to_status`, `payload (JSONB)` | Indexed on `(order_id, created_at)` |
| `payment_webhooks` | `id (TEXT PK)`, `event_type`, `order_id (FK)`, `amount`, `payload (JSONB)` | Primary key `id` enforces webhook idempotency |
| `idempotency_keys` | `key (TEXT PK)`, `user_id`, `endpoint`, `request_hash`, `response_status`, `response_body` | Stores canonical SHA-256 request hash for `409` conflict detection |

### Redis Keys

| Key | Type | Purpose |
| --- | --- | --- |
| `riders:geo` | GEO | Live coordinates of online riders |
| `riders:last_seen` | ZSET | Heartbeat epoch seconds for 60s offline eviction |
| `rider:meta:<riderId>` | HASH | Latest `lat`, `lng`, `ts`, `ewma_speed_kmh` (TTL 1h) |
| `rider:active_orders:<riderId>` | SET | Active order IDs for zero-DB Pub/Sub fan-out |
| `order:track:<orderId>` | Pub/Sub | Real-time location, status, and batch SSE updates |
| `surge:zones` / `surge:zone:<zoneId>` | SET / HASH | Active ~1.1 km grid cells and `waiting_orders` counts |
| `rl:<role>:<id>` | ZSET | Per-role sliding-window rate-limit timestamps |

## Trade-Offs

| Decision | Benefit | Trade-Off |
| --- | --- | --- |
| **Redis-only GPS pings** | Zero Postgres write load at 5s intervals; sub-ms pipeline latency. | Historical breadcrumb trails aren't persisted in Postgres (only latest coords + EWMA speed live in Redis). |
| **Dedicated Redis subscriber per SSE stream** | Simple lifecycle and clean isolation per client disconnect. | Hits Redis free-tier max connection limits (~30–50) faster than a single multiplexed subscriber. |
| **Single deployable (API + BullMQ + Sweeper)** | Simple deployment on one Render/Docker service with shared modules. | Under heavy scale, the BullMQ worker should be split into its own container/service for independent scaling. |
| **Haversine × `1.35` + EWMA speed ETA** | Zero external maps API cost/latency; deterministic and fast. | Less accurate than live turn-by-turn traffic APIs (Google Maps/OSRM) during severe congestion. |
| **Row-level `FOR UPDATE` locking on accept** | Guarantees zero double-assignment and exact capacity enforcement even across multiple replicas. | Slightly higher contention on a single hot order row (negligible because only the winning rider commits). |
| **Fail-open rate limiter on Redis blip** | Transient Redis issues won't take down the entire API. | Brief window without throttling if Redis goes down. |

## Verification

- **Unit & HTTP contract suite (`tests/unit.test.js`)**: Runs without external services (`npm test`), covering state transitions, HMAC signatures, raw-body webhook checks, ETA math, delay classification, batching, surge logic, rate limiting, and OpenAPI completeness.
- **Concurrency integration suite (`tests/concurrency.integration.test.js`)**: Exercises 20 parallel accepts on 1 order, 10 parallel orders on 1 capacity-2 rider, post-30s late accept rejection, forged/replayed webhooks, and idempotent order creation against live PostgreSQL and Redis.
- **Load simulator (`scripts/simulate.js`)**: Seeds moving riders and orders via `/api/eval/actors`, drives the full order lifecycle with GPS pings, and prints a latency and zero-double-assignment scorecard.
