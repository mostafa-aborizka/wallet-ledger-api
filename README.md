# Wallet & Payment Ledger API (`wallet-ledger-api`)

Production-grade Digital Wallet & Double-Entry Payment Ledger API built with **NestJS**, **TypeScript**, **PostgreSQL (Prisma)**, **Redis**, and **BullMQ**.

## Stack
- **API:** NestJS 11, TypeScript (strict), `class-validator`, `@nestjs/swagger`, `nestjs-pino`, `helmet`
- **Database:** PostgreSQL 16 + Prisma ORM (double-entry ledger with `BigInt` minor units)
- **Cache & Queues:** Redis 7 + BullMQ
- **Local Email:** Mailpit (`http://localhost:8025`)

## Local Quickstart

```bash
# 1. Copy environment config
cp .env.example .env

# 2. Start PostgreSQL, Redis, and Mailpit
docker compose up -d

# 3. Install dependencies & run migrations + seed
npm install
npx prisma migrate dev
npm run prisma:seed

# 4. Run API in watch mode
npm run start:dev
```

- **Health check:** `GET http://localhost:3000/api/v1/health`
- **Swagger docs:** `http://localhost:3000/docs`
- **Mailpit UI:** `http://localhost:8025`
