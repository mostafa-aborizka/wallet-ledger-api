import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { Currency } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { GlobalExceptionFilter } from '../src/common/filters/http-exception.filter';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';
import { signWebhookPayload } from '../src/webhooks/webhook-signature.util';

describe('Global Double-Entry Ledger Invariants (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let redis: RedisService;
  let webhookSecret: string;

  const createdUserIds: string[] = [];
  const createdWalletIds: string[] = [];
  const createdExternalEventIds: string[] = [];
  let treasuryId: string;
  let treasuryDelta = 0n;

  const clearRateLimitKeys = async () => {
    const client = redis.getClient();
    const keys = await client.keys('rl:*');
    if (keys.length > 0) {
      await client.del(...keys);
    }
  };

  const registerUser = async (name: string) => {
    await clearRateLimitKeys();
    const email = `inv-${randomUUID()}@wallet-ledger.test`;
    const res = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        email,
        fullName: name,
        password: 'StrongPassword123!',
      })
      .expect(201);

    createdUserIds.push(res.body.user.id);
    createdWalletIds.push(res.body.user.walletId);

    return {
      userId: res.body.user.id as string,
      walletId: res.body.user.walletId as string,
      email,
      accessToken: res.body.accessToken as string,
    };
  };

  const depositViaSignedWebhook = async (accessToken: string, amount: number) => {
    const intentRes = await request(app.getHttpServer())
      .post('/api/v1/deposits/intent')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ amount })
      .expect(201);

    const externalEventId = `evt_inv_${randomUUID()}`;
    createdExternalEventIds.push(externalEventId);

    const payload = {
      externalEventId,
      provider: 'mock_paymob',
      eventType: 'payment.succeeded',
      depositReference: intentRes.body.reference,
      amount,
      currency: Currency.EGP,
    };
    const rawBody = JSON.stringify(payload);
    const now = Math.floor(Date.now() / 1000);
    const sig = signWebhookPayload(rawBody, now, webhookSecret);

    await request(app.getHttpServer())
      .post('/api/v1/webhooks/payments')
      .set('Content-Type', 'application/json')
      .set('X-Webhook-Timestamp', String(now))
      .set('X-Webhook-Signature', sig)
      .send(rawBody)
      .expect(200);

    // Also fire an immediate duplicate webhook to ensure zero impact on invariants
    await request(app.getHttpServer())
      .post('/api/v1/webhooks/payments')
      .set('Content-Type', 'application/json')
      .set('X-Webhook-Timestamp', String(now))
      .set('X-Webhook-Signature', sig)
      .send(rawBody)
      .expect(200);

    treasuryDelta -= BigInt(amount);
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication({ rawBody: true });
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();

    prisma = app.get(PrismaService);
    redis = app.get(RedisService);
    webhookSecret = app.get(ConfigService).getOrThrow<string>('WEBHOOK_SIGNING_SECRET');

    const treasury = await prisma.wallet.findUniqueOrThrow({
      where: { code: 'TREASURY_EGP' },
    });
    treasuryId = treasury.id;
  });

  afterAll(async () => {
    await clearRateLimitKeys();

    if (createdExternalEventIds.length > 0) {
      await prisma.webhookEvent.deleteMany({
        where: { externalEventId: { in: createdExternalEventIds } },
      });
    }

    if (createdWalletIds.length > 0) {
      await prisma.depositIntent.deleteMany({
        where: { walletId: { in: createdWalletIds } },
      });

      const entries = await prisma.ledgerEntry.findMany({
        where: { walletId: { in: createdWalletIds } },
        select: { transactionId: true },
      });
      const txIds = [...new Set(entries.map((e) => e.transactionId))];

      if (txIds.length > 0) {
        await prisma.ledgerEntry.deleteMany({
          where: { transactionId: { in: txIds } },
        });
        await prisma.ledgerTransaction.deleteMany({
          where: { id: { in: txIds } },
        });
      }

      if (treasuryDelta !== 0n) {
        await prisma.wallet.update({
          where: { id: treasuryId },
          data: { balance: { decrement: treasuryDelta } },
        });
      }
    }

    if (createdUserIds.length > 0) {
      await prisma.idempotencyKey.deleteMany({
        where: { userId: { in: createdUserIds } },
      });
      await prisma.wallet.deleteMany({
        where: { userId: { in: createdUserIds } },
      });
      await prisma.user.deleteMany({
        where: { id: { in: createdUserIds } },
      });
    }

    await app.close();
  });

  it('maintains SUM(entries) === wallet.balance and global zero-sum === 0 across full workflow', async () => {
    const alice = await registerUser('Alice Invariant');
    const bob = await registerUser('Bob Invariant');
    const charlie = await registerUser('Charlie Invariant');

    // 1. Fund Alice (1,000 EGP) and Bob (500 EGP) via signed webhooks (+ duplicate deliveries)
    await depositViaSignedWebhook(alice.accessToken, 100_000);
    await depositViaSignedWebhook(bob.accessToken, 50_000);
    await clearRateLimitKeys();

    // 2. Execute concurrent multi-party transfers + an idempotent replay
    const replayKey = `inv-replay-${randomUUID()}`;
    const [r1, r2, r3, r4] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/v1/transfers')
        .set('Authorization', `Bearer ${alice.accessToken}`)
        .set('Idempotency-Key', replayKey)
        .send({ recipientEmail: bob.email, amount: 30_000 }),
      request(app.getHttpServer())
        .post('/api/v1/transfers')
        .set('Authorization', `Bearer ${bob.accessToken}`)
        .set('Idempotency-Key', `inv-b-c-${randomUUID()}`)
        .send({ recipientEmail: charlie.email, amount: 25_000 }),
      request(app.getHttpServer())
        .post('/api/v1/transfers')
        .set('Authorization', `Bearer ${alice.accessToken}`)
        .set('Idempotency-Key', `inv-a-c-${randomUUID()}`)
        .send({ recipientEmail: charlie.email, amount: 20_000 }),
      request(app.getHttpServer())
        .post('/api/v1/transfers')
        .set('Authorization', `Bearer ${bob.accessToken}`)
        .set('Idempotency-Key', `inv-b-a-${randomUUID()}`)
        .send({ recipientEmail: alice.email, amount: 10_000 }),
    ]);

    expect([r1.status, r2.status, r3.status, r4.status]).toEqual([201, 201, 201, 201]);

    // Replay Alice -> Bob with same Idempotency-Key
    const replayed = await request(app.getHttpServer())
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .set('Idempotency-Key', replayKey)
      .send({ recipientEmail: bob.email, amount: 30_000 })
      .expect(201);
    expect(replayed.headers['idempotency-replayed']).toBe('true');

    // Verify expected final balances:
    // Alice:   100,000 - 30,000 - 20,000 + 10,000 = 60,000
    // Bob:      50,000 + 30,000 - 25,000 - 10,000 = 45,000
    // Charlie:       0 + 25,000 + 20,000          = 45,000
    const wallets = await prisma.wallet.findMany();
    const groupedByWallet = await prisma.ledgerEntry.groupBy({
      by: ['walletId'],
      _sum: { amount: true },
    });
    const entrySumMap = new Map(
      groupedByWallet.map((g) => [g.walletId, g._sum.amount ?? 0n]),
    );

    // Invariant 1: Every single wallet's cached balance equals the sum of its immutable ledger entries
    for (const wallet of wallets) {
      const expectedBalance = entrySumMap.get(wallet.id) ?? 0n;
      expect(wallet.balance).toBe(expectedBalance);
      if (wallet.type === 'USER') {
        expect(wallet.balance >= 0n).toBe(true);
      }
    }

    // Invariant 2: Global zero-sum across ALL ledger entries in PostgreSQL === 0
    const globalEntrySum = await prisma.ledgerEntry.aggregate({
      _sum: { amount: true },
    });
    expect(globalEntrySum._sum.amount ?? 0n).toBe(0n);

    // Invariant 3: Every individual LedgerTransaction sums to 0
    const groupedByTx = await prisma.ledgerEntry.groupBy({
      by: ['transactionId'],
      _sum: { amount: true },
    });
    for (const txGroup of groupedByTx) {
      expect(txGroup._sum.amount ?? 0n).toBe(0n);
    }

    // Double-check exact user balances
    const byId = new Map(wallets.map((w) => [w.id, w.balance]));
    expect(byId.get(alice.walletId)).toBe(60_000n);
    expect(byId.get(bob.walletId)).toBe(45_000n);
    expect(byId.get(charlie.walletId)).toBe(45_000n);
  });
});
