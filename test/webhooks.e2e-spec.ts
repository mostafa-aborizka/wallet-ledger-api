import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { Currency, DepositIntentStatus } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { GlobalExceptionFilter } from '../src/common/filters/http-exception.filter';
import { NotificationsService } from '../src/notifications/notifications.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';
import { signWebhookPayload } from '../src/webhooks/webhook-signature.util';

async function waitForBullMqJobCompleted(
  notificationsService: NotificationsService,
  jobId: string,
  timeoutMs = 10_000,
): Promise<string | undefined> {
  const queue = notificationsService.getQueue();
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const job = await queue.getJob(jobId);
    if (job) {
      const state = await job.getState();
      if (state === 'completed' || state === 'failed') {
        return state;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  return undefined;
}

describe('Deposits, HMAC Webhooks & BullMQ Receipts (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let redis: RedisService;
  let notificationsService: NotificationsService;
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
    const email = `webhook-${randomUUID()}@wallet-ledger.test`;
    const res = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        email,
        fullName: name,
        password: 'StrongPassword123!',
      })
      .expect(201);

    const userId = res.body.user.id as string;
    const walletId = res.body.user.walletId as string;
    createdUserIds.push(userId);
    createdWalletIds.push(walletId);

    return {
      userId,
      walletId,
      email,
      accessToken: res.body.accessToken as string,
    };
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
    notificationsService = app.get(NotificationsService);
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

  it('rejects missing, tampered, and expired HMAC signatures', async () => {
    const user = await registerUser('Security Tester');
    const intentRes = await request(app.getHttpServer())
      .post('/api/v1/deposits/intent')
      .set('Authorization', `Bearer ${user.accessToken}`)
      .send({ amount: 50_000 })
      .expect(201);

    const payload = {
      externalEventId: `evt_sec_${randomUUID()}`,
      provider: 'mock_paymob',
      eventType: 'payment.succeeded',
      depositReference: intentRes.body.reference,
      amount: 50_000,
      currency: Currency.EGP,
    };
    const rawBody = JSON.stringify(payload);
    const now = Math.floor(Date.now() / 1000);

    // 1. Missing signature headers -> 401
    await request(app.getHttpServer())
      .post('/api/v1/webhooks/payments')
      .set('Content-Type', 'application/json')
      .send(rawBody)
      .expect(401);

    // 2. Tampered body after signing -> 401
    const validSig = signWebhookPayload(rawBody, now, webhookSecret);
    const tamperedBody = JSON.stringify({ ...payload, amount: 999_999 });
    await request(app.getHttpServer())
      .post('/api/v1/webhooks/payments')
      .set('Content-Type', 'application/json')
      .set('X-Webhook-Timestamp', String(now))
      .set('X-Webhook-Signature', validSig)
      .send(tamperedBody)
      .expect(401);

    // 3. Expired timestamp (> 5 min old) -> 401
    const expiredTs = now - 400;
    const expiredSig = signWebhookPayload(rawBody, expiredTs, webhookSecret);
    await request(app.getHttpServer())
      .post('/api/v1/webhooks/payments')
      .set('Content-Type', 'application/json')
      .set('X-Webhook-Timestamp', String(expiredTs))
      .set('X-Webhook-Signature', expiredSig)
      .send(rawBody)
      .expect(401);

    // Wallet must still be 0
    const wallet = await prisma.wallet.findUniqueOrThrow({ where: { id: user.walletId } });
    expect(wallet.balance).toBe(0n);
  });

  it('credits wallet via signed webhook, deduplicates retries, and processes BullMQ receipt emails', async () => {
    const alice = await registerUser('Alice Deposit');
    const bob = await registerUser('Bob Receiver');

    const intentRes = await request(app.getHttpServer())
      .post('/api/v1/deposits/intent')
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .send({ amount: 50_000 }) // 500.00 EGP
      .expect(201);

    expect(intentRes.body).toEqual(
      expect.objectContaining({
        amount: '50000',
        formattedAmount: '500.00',
        status: DepositIntentStatus.PENDING,
      }),
    );

    const depositRef = intentRes.body.reference as string;
    const externalEventId = `evt_ok_${randomUUID()}`;
    createdExternalEventIds.push(externalEventId);

    const payload = {
      externalEventId,
      provider: 'mock_paymob',
      eventType: 'payment.succeeded',
      depositReference: depositRef,
      amount: 50_000,
      currency: Currency.EGP,
    };
    const rawBody = JSON.stringify(payload);
    const now = Math.floor(Date.now() / 1000);
    const signature = signWebhookPayload(rawBody, now, webhookSecret);

    // 1. Valid signed webhook credits Alice from TREASURY_EGP
    const webhookRes = await request(app.getHttpServer())
      .post('/api/v1/webhooks/payments')
      .set('Content-Type', 'application/json')
      .set('X-Webhook-Timestamp', String(now))
      .set('X-Webhook-Signature', signature)
      .send(rawBody)
      .expect(200);

    treasuryDelta -= 50_000n;

    expect(webhookRes.body).toEqual(
      expect.objectContaining({
        received: true,
        deduplicated: false,
        externalEventId,
        depositReference: depositRef,
        status: DepositIntentStatus.COMPLETED,
        transactionId: expect.any(String),
      }),
    );

    const depositTxId = webhookRes.body.transactionId as string;

    // 2. Duplicate delivery with exact same externalEventId -> 200 deduplicated=true, NO double credit
    const dupRes = await request(app.getHttpServer())
      .post('/api/v1/webhooks/payments')
      .set('Content-Type', 'application/json')
      .set('X-Webhook-Timestamp', String(now))
      .set('X-Webhook-Signature', signature)
      .send(rawBody)
      .expect(200);

    expect(dupRes.body).toEqual(
      expect.objectContaining({
        received: true,
        deduplicated: true,
        externalEventId,
      }),
    );

    // 3. New externalEventId targeting same already-COMPLETED deposit intent -> safe no-op, NO double credit
    const secondEventId = `evt_second_${randomUUID()}`;
    createdExternalEventIds.push(secondEventId);
    const secondPayload = { ...payload, externalEventId: secondEventId };
    const secondRaw = JSON.stringify(secondPayload);
    const secondSig = signWebhookPayload(secondRaw, now, webhookSecret);

    const secondRes = await request(app.getHttpServer())
      .post('/api/v1/webhooks/payments')
      .set('Content-Type', 'application/json')
      .set('X-Webhook-Timestamp', String(now))
      .set('X-Webhook-Signature', secondSig)
      .send(secondRaw)
      .expect(200);

    expect(secondRes.body.status).toBe(DepositIntentStatus.COMPLETED);

    // Verify Alice has exactly 50,000 piasters and double-entry sum === 0
    const aliceWallet = await prisma.wallet.findUniqueOrThrow({ where: { id: alice.walletId } });
    expect(aliceWallet.balance).toBe(50_000n);

    const depositEntries = await prisma.ledgerEntry.findMany({
      where: { transactionId: depositTxId },
    });
    expect(depositEntries).toHaveLength(2);
    expect(depositEntries.reduce((acc, e) => acc + e.amount, 0n)).toBe(0n);

    // 4. Verify BullMQ worker completed the deposit receipt job (and delivered to Mailpit)
    const depositJobState = await waitForBullMqJobCompleted(
      notificationsService,
      `deposit-receipt-${depositTxId}`,
    );
    expect(depositJobState).toBe('completed');

    // 5. Execute a P2P transfer using the deposited funds -> verify BullMQ transfer receipt completes too
    const transferRes = await request(app.getHttpServer())
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .set('Idempotency-Key', `trf-after-dep-${randomUUID()}`)
      .send({
        recipientEmail: bob.email,
        amount: 15_000,
        note: 'Post-deposit transfer',
      })
      .expect(201);

    const transferJobState = await waitForBullMqJobCompleted(
      notificationsService,
      `transfer-receipt-${transferRes.body.transactionId}`,
    );
    expect(transferJobState).toBe('completed');
  });

  it('marks deposit intent as FAILED without crediting wallet on payment.failed webhook', async () => {
    const user = await registerUser('Failed Deposit User');

    const intentRes = await request(app.getHttpServer())
      .post('/api/v1/deposits/intent')
      .set('Authorization', `Bearer ${user.accessToken}`)
      .send({ amount: 25_000 })
      .expect(201);

    const externalEventId = `evt_fail_${randomUUID()}`;
    createdExternalEventIds.push(externalEventId);

    const payload = {
      externalEventId,
      provider: 'mock_paymob',
      eventType: 'payment.failed',
      depositReference: intentRes.body.reference,
      amount: 25_000,
      currency: Currency.EGP,
    };
    const rawBody = JSON.stringify(payload);
    const now = Math.floor(Date.now() / 1000);
    const sig = signWebhookPayload(rawBody, now, webhookSecret);

    const res = await request(app.getHttpServer())
      .post('/api/v1/webhooks/payments')
      .set('Content-Type', 'application/json')
      .set('X-Webhook-Timestamp', String(now))
      .set('X-Webhook-Signature', sig)
      .send(rawBody)
      .expect(200);

    expect(res.body.status).toBe(DepositIntentStatus.FAILED);

    const wallet = await prisma.wallet.findUniqueOrThrow({ where: { id: user.walletId } });
    expect(wallet.balance).toBe(0n);
  });
});
