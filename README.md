# Wallet & Payment Ledger API (`wallet-ledger-api`)

[![CI](https://github.com/mostafa-aborizka/wallet-ledger-api/actions/workflows/ci.yml/badge.svg)](https://github.com/mostafa-aborizka/wallet-ledger-api/actions/workflows/ci.yml)

A production-grade **Digital Wallet & Double-Entry Payment Ledger API** built with **NestJS**, **TypeScript**, **PostgreSQL (Prisma)**, **Redis**, and **BullMQ**. Engineered for financial data integrity, deadlock-free concurrency, atomic idempotency, and cryptographically verified webhook ingestion.

### Live Deployment
- **Interactive Swagger Docs:** https://wallet-ledger-4aaf4.containers.snapdeploy.app/docs
- **Health Check (Postgres + Redis):** https://wallet-ledger-4aaf4.containers.snapdeploy.app/api/v1/health

---

## System Architecture

```mermaid
flowchart LR
    Client["Client / Swagger UI"] --> API["NestJS API (TypeScript)"]
    Gateway["Payment Gateway / Simulator CLI"] -->|"HMAC-SHA256 + Timestamp"| API

    API -->|"Lua Token Rotation &\nSliding-Window Rate Limit"| Redis[("Redis")]
    API -->|"Double-Entry TX +\nOrdered FOR UPDATE Locks"| PG[("PostgreSQL")]
    API -->|"Post-Commit Receipt Job"| Queue["BullMQ Queue\n(Redis)"]
    Queue --> Worker["Notifications Worker\n(Exponential Backoff)"]
    Worker --> Mail["Mailpit (Local) /\nStructured Log (Prod)"]
```

---

## Engineering Highlights

- **Strict Double-Entry Ledger (`BigInt` Minor Units):** All balances and entries are stored as 64-bit integer piasters (`100 EGP = 10000`) and serialized as base-10 strings in JSON to prevent float rounding errors and 32-bit/53-bit overflows. Every transaction posts balanced immutable `LedgerEntry` rows summing to `0` (using a seeded system `TREASURY_EGP` funding wallet). A PostgreSQL `CHECK` constraint (`type <> 'USER' OR balance >= 0`) enforces non-negative user balances at the database layer.
- **Deadlock-Free Concurrency Control:** P2P transfers and deposits lock both participating wallets in deterministic ascending UUID order (`SELECT ... FROM wallets WHERE id IN ($1, $2) ORDER BY id ASC FOR UPDATE`) inside a single Prisma transaction, preventing both overdrafts and simultaneous `A ↔ B` circular-wait deadlocks.
- **Atomic Stripe-Style Idempotency (`Idempotency-Key`):** Scoped to `(userId, key)` with a deterministic SHA-256 canonical payload hash. Keys are claimed as `IN_PROGRESS` before execution and transitioned to `COMPLETED` with the saved response **inside the same database transaction** as the transfer—eliminating crash-window double charges. Replays return the exact saved response with `Idempotency-Replayed: true`; payload mismatches or in-flight collisions return `409 Conflict`.
- **Auth & Redis Security (Atomic Lua Scripts):** Passwords are hashed with Node's built-in memory-hard `crypto.scrypt` + per-user random salt + `timingSafeEqual` (with dummy-hash timing equalization on unknown emails). Access JWTs are short-lived (`15m`), paired with opaque rotating refresh tokens stored **SHA-256 hashed** in Redis. Rotation runs inside an atomic Lua script that detects reuse of already-rotated tokens and immediately revokes the entire session family. Sensitive endpoints are protected by a Lua-backed Redis Sorted Set **sliding-window rate limiter**.
- **Raw-Body HMAC-SHA256 Payment Webhooks:** Preserves exact raw request bytes (`rawBody: true`), signs `"${timestamp}.${rawBody}"` with `HMAC-SHA256`, enforces a `±5 min` replay window, compares signatures via `crypto.timingSafeEqual`, and deduplicates incoming deliveries by unique `externalEventId` plus row-locked `DepositIntent` state.
- **Post-Commit BullMQ Async Worker:** Receipt notification jobs are enqueued only *after* PostgreSQL commits (never on rollback or idempotent replay) with deterministic `jobId` deduplication, 5 retry attempts, exponential backoff (`2s → 4s → 8s → 16s → 32s`), and dead-letter retention (`removeOnFail: false`).
- **Composite Keyset Cursor Pagination:** Ledger history uses an opaque base64url `(createdAt, id)` cursor backed by a composite index `(wallet_id, created_at DESC, id DESC)` and `limit + 1` lookahead—avoiding `OFFSET` scans, `COUNT(*)`, and page drift even on identical-millisecond entries.

---

## Tech Stack

| Layer | Technology |
|---|---|
| **Framework & Language** | NestJS 11, TypeScript (strict), `class-validator`, `@nestjs/swagger` |
| **Database & ORM** | PostgreSQL 16 (Neon in prod), Prisma 7 (`@prisma/adapter-pg`) |
| **Cache, Rate Limiting & Queues** | Redis 7 (Redis Cloud in prod), `ioredis`, custom Lua scripts, BullMQ |
| **Security & Observability** | `crypto.scrypt`, `@nestjs/jwt`, `helmet`, `nestjs-pino` (auth header redaction) |
| **Testing & CI/CD** | Jest, Supertest, GitHub Actions (Postgres + Redis + Mailpit services) |
| **Container & Hosting** | Multi-stage Docker (`node:24-bookworm-slim`), Docker Compose, SnapDeploy |

---

## API Overview (`/api/v1`)

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/api/v1/health` | Public | Probes PostgreSQL (`SELECT 1`) & Redis (`PING`) readiness |
| `POST` | `/api/v1/auth/register` | Public (Rate-limited) | Register user + atomically provision `EGP` wallet |
| `POST` | `/api/v1/auth/login` | Public (Rate-limited) | Issue 15m access JWT + 7d rotating refresh token |
| `POST` | `/api/v1/auth/refresh` | Public (Rate-limited) | Rotate refresh token (revokes full family on reuse) |
| `POST` | `/api/v1/auth/logout` | Public | Revoke refresh token session family in Redis |
| `GET` | `/api/v1/auth/me` | Bearer JWT | Authenticated user profile & wallet summary |
| `GET` | `/api/v1/wallets/me` | Bearer JWT | Authenticated user's wallet balance & metadata |
| `GET` | `/api/v1/wallets/me/transactions` | Bearer JWT | Composite cursor-paginated ledger history (`limit`, `cursor`, `type`, `from`, `to`) |
| `POST` | `/api/v1/transfers` | Bearer JWT + `Idempotency-Key` | Deadlock-free, idempotent P2P wallet transfer (by email or wallet ID) |
| `POST` | `/api/v1/deposits/intent` | Bearer JWT | Create a `PENDING` deposit intent returning a unique `reference` |
| `POST` | `/api/v1/webhooks/payments` | HMAC-SHA256 Signature | Ingest signed `payment.succeeded` / `payment.failed` webhooks |

---

## Local Quickstart

### Prerequisites
- Node.js 22+ (tested on Node 24)
- Docker & Docker Compose

### Setup & Run
```bash
# 1. Clone & install dependencies
git clone https://github.com/mostafa-aborizka/wallet-ledger-api.git
cd wallet-ledger-api
npm install

# 2. Configure environment variables
cp .env.example .env

# 3. Start PostgreSQL (5433), Redis (6380), and Mailpit (1025 / 8025)
docker compose up -d

# 4. Generate Prisma Client, apply migrations, and seed TREASURY_EGP
npx prisma generate
npx prisma migrate deploy
npm run prisma:seed

# 5. Start the API in watch mode
npm run start:dev
```

- **Swagger UI:** http://localhost:3000/docs
- **Health Check:** http://localhost:3000/api/v1/health
- **Mailpit Inbox (local receipts):** http://localhost:8025

---

## Demo: Simulating Signed Payment Webhooks

After creating a deposit intent via `POST /api/v1/deposits/intent` (returning `reference`, e.g. `dep_...`), test the full signed webhook flow with the built-in simulator CLI:

```bash
# Valid signed deposit webhook (credits wallet & sends receipt to Mailpit)
npm run simulate:payment -- --ref dep_xxx --amount 50000 --mode ok

# Duplicate webhook delivery (returns 200 deduplicated=true, zero double-credit)
npm run simulate:payment -- --ref dep_xxx --amount 50000 --mode duplicate

# Tampered payload after signing (rejected with 401)
npm run simulate:payment -- --ref dep_xxx --amount 50000 --mode tampered

# Expired timestamp > 5 minutes old (rejected with 401)
npm run simulate:payment -- --ref dep_xxx --amount 50000 --mode expired

# Failed payment event (marks intent FAILED, no funds moved)
npm run simulate:payment -- --ref dep_xxx --amount 50000 --mode failed
```

---

## Automated Verification Suite

Run all checks locally against Docker PostgreSQL, Redis, and Mailpit:

```bash
npm run typecheck   # Strict TypeScript check
npm run lint        # ESLint across src, test, prisma, scripts
npm run build       # Production NestJS build
npm test            # Unit tests (money, scrypt, cursor codec, idempotency hash, HMAC signatures)
npm run test:e2e    # Full integration, concurrency, deadlock & invariant suite
```

### What the E2E Suite Proves
- **Overdraft Concurrency Safety (`test/transfers.e2e-spec.ts`):** 10 simultaneous `250 EGP` transfers from a `1,000 EGP` wallet produce exact `4 × 201` and `6 × 422` responses with final balance `0`.
- **Deadlock Freedom (`test/transfers.e2e-spec.ts`):** 10 simultaneous opposing transfers (`5 Alice → Bob` and `5 Bob → Alice`) all succeed (`10/10 201`) with zero PostgreSQL deadlocks.
- **Idempotency Replay & Conflict (`test/transfers.e2e-spec.ts`):** Replays return `Idempotency-Replayed: true` with no double debit; payload mismatches return `409 Conflict`.
- **Auth & Redis Security (`test/auth.e2e-spec.ts`):** Verifies hashed Redis token storage, refresh rotation, full session-family revocation on reuse detection, logout revocation, and `429` sliding-window rate limiting with `Retry-After`.
- **Composite Cursor Stability (`test/wallets.e2e-spec.ts`):** Walks paginated entries sharing identical millisecond timestamps with zero duplicates and zero skipped rows.
- **Webhook Security & BullMQ Delivery (`test/webhooks.e2e-spec.ts`):** Rejects missing/tampered/expired signatures, deduplicates retries, and verifies BullMQ worker completion for both deposit and transfer receipts.
- **Global Zero-Sum Ledger Invariant (`test/ledger-invariant.e2e-spec.ts`):** Asserts `SUM(ledger_entries) === wallet.balance` for every wallet and global `SUM(ledger_entries) === 0` across the entire database.
