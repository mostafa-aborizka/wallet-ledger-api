import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { LedgerTransactionType } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { GlobalExceptionFilter } from '../src/common/filters/http-exception.filter';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';

describe('Transfers, Concurrency, Deadlocks & Idempotency (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let redis: RedisService;

  const createdUserIds: string[] = [];
  const createdWalletIds: string[] = [];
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
    const email = `transfer-${randomUUID()}@wallet-ledger.test`;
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

  /**
   * Funds a user wallet via a balanced double-entry DEPOSIT from TREASURY_EGP
   * so ledger invariants hold strictly across all wallets.
   */
  const fundWallet = async (walletId: string, amount: bigint) => {
    await prisma.$transaction(async (tx) => {
      const treasury = await tx.wallet.update({
        where: { id: treasuryId },
        data: { balance: { decrement: amount } },
      });
      const userWallet = await tx.wallet.update({
        where: { id: walletId },
        data: { balance: { increment: amount } },
      });
      const ledgerTx = await tx.ledgerTransaction.create({
        data: {
          type: LedgerTransactionType.DEPOSIT,
          reference: `test_dep_${randomUUID()}`,
          description: 'Test funding',
        },
      });
      await tx.ledgerEntry.createMany({
        data: [
          {
            transactionId: ledgerTx.id,
            walletId: treasuryId,
            amount: -amount,
            balanceAfter: treasury.balance,
          },
          {
            transactionId: ledgerTx.id,
            walletId,
            amount,
            balanceAfter: userWallet.balance,
          },
        ],
      });
    });

    treasuryDelta -= amount;
  };

  const assertWalletLedgerInvariant = async (walletId: string) => {
    const [wallet, aggregate] = await Promise.all([
      prisma.wallet.findUniqueOrThrow({ where: { id: walletId } }),
      prisma.ledgerEntry.aggregate({
        where: { walletId },
        _sum: { amount: true },
      }),
    ]);

    const summed = aggregate._sum.amount ?? 0n;
    expect(wallet.balance).toBe(summed);
    expect(wallet.balance >= 0n).toBe(true);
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

    const treasury = await prisma.wallet.findUniqueOrThrow({
      where: { code: 'TREASURY_EGP' },
    });
    treasuryId = treasury.id;
  });

  afterAll(async () => {
    await clearRateLimitKeys();

    if (createdWalletIds.length > 0) {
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

  it('posts a double-entry transfer by email, enforces guards, and replays idempotently', async () => {
    const alice = await registerUser('Alice Transfer');
    const bob = await registerUser('Bob Transfer');
    await fundWallet(alice.walletId, 50_000n); // 500.00 EGP

    // Missing Idempotency-Key -> 400
    await request(app.getHttpServer())
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .send({ recipientEmail: bob.email, amount: 10_000 })
      .expect(400);

    // Self-transfer -> 400
    await request(app.getHttpServer())
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .set('Idempotency-Key', `self-${randomUUID()}`)
      .send({ recipientWalletId: alice.walletId, amount: 10_000 })
      .expect(400);

    // Unknown recipient -> 404
    await request(app.getHttpServer())
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .set('Idempotency-Key', `missing-${randomUUID()}`)
      .send({ recipientEmail: 'missing@wallet-ledger.test', amount: 10_000 })
      .expect(404);

    // Insufficient funds -> 422 (and key is released on rollback)
    const retryAfterFundingKey = `insuff-${randomUUID()}`;
    await request(app.getHttpServer())
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .set('Idempotency-Key', retryAfterFundingKey)
      .send({ recipientEmail: bob.email, amount: 999_999 })
      .expect(422);

    // Valid transfer of 200.00 EGP (20000 piasters)
    const idemKey = `trf-${randomUUID()}`;
    const firstRes = await request(app.getHttpServer())
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .set('Idempotency-Key', idemKey)
      .send({
        recipientEmail: bob.email,
        amount: 20_000,
        note: 'Rent split',
      })
      .expect(201);

    expect(firstRes.headers['idempotency-replayed']).toBeUndefined();
    expect(firstRes.body).toEqual(
      expect.objectContaining({
        amount: '20000',
        formattedAmount: '200.00',
        senderWalletId: alice.walletId,
        recipientWalletId: bob.walletId,
        senderBalanceAfter: '30000',
        formattedSenderBalanceAfter: '300.00',
        note: 'Rent split',
      }),
    );

    // Exact replay with same Idempotency-Key + same payload -> 201 replayed, NO second debit
    const replayRes = await request(app.getHttpServer())
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .set('Idempotency-Key', idemKey)
      .send({
        recipientEmail: bob.email,
        amount: 20_000,
        note: 'Rent split',
      })
      .expect(201);

    expect(replayRes.headers['idempotency-replayed']).toBe('true');
    expect(replayRes.body.transactionId).toBe(firstRes.body.transactionId);

    // Reusing same Idempotency-Key with DIFFERENT amount -> 409 Conflict
    await request(app.getHttpServer())
      .post('/api/v1/transfers')
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .set('Idempotency-Key', idemKey)
      .send({
        recipientEmail: bob.email,
        amount: 25_000,
        note: 'Rent split',
      })
      .expect(409);

    // Verify double-entry sum === 0 for the transaction
    const txEntries = await prisma.ledgerEntry.findMany({
      where: { transactionId: firstRes.body.transactionId },
    });
    expect(txEntries).toHaveLength(2);
    expect(txEntries.reduce((acc, e) => acc + e.amount, 0n)).toBe(0n);

    await assertWalletLedgerInvariant(alice.walletId);
    await assertWalletLedgerInvariant(bob.walletId);
  });

  it('prevents overdraft under 10 concurrent transfers (4 succeed, 6 fail with 422)', async () => {
    const alice = await registerUser('Alice Concurrency');
    const bob = await registerUser('Bob Concurrency');
    await fundWallet(alice.walletId, 100_000n); // 1,000.00 EGP
    await clearRateLimitKeys();

    // Fire 10 simultaneous 250.00 EGP transfers -> max 4 can succeed
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        request(app.getHttpServer())
          .post('/api/v1/transfers')
          .set('Authorization', `Bearer ${alice.accessToken}`)
          .set('Idempotency-Key', `conc-overdraft-${idx}-${randomUUID()}`)
          .send({
            recipientWalletId: bob.walletId,
            amount: 25_000,
            note: `Burst ${idx}`,
          }),
      ),
    );

    const statusCounts = responses.reduce<Record<number, number>>((acc, r) => {
      acc[r.status] = (acc[r.status] ?? 0) + 1;
      return acc;
    }, {});

    expect(statusCounts[201]).toBe(4);
    expect(statusCounts[422]).toBe(6);

    const [aliceWallet, bobWallet] = await Promise.all([
      prisma.wallet.findUniqueOrThrow({ where: { id: alice.walletId } }),
      prisma.wallet.findUniqueOrThrow({ where: { id: bob.walletId } }),
    ]);

    expect(aliceWallet.balance).toBe(0n);
    expect(bobWallet.balance).toBe(100_000n);

    await assertWalletLedgerInvariant(alice.walletId);
    await assertWalletLedgerInvariant(bob.walletId);
  });

  it('prevents deadlocks during 10 simultaneous opposing A->B and B->A transfers', async () => {
    const alice = await registerUser('Alice Deadlock');
    const bob = await registerUser('Bob Deadlock');
    await fundWallet(alice.walletId, 100_000n); // 1,000.00 EGP
    await fundWallet(bob.walletId, 100_000n); // 1,000.00 EGP
    await clearRateLimitKeys();

    // 5 concurrent Alice -> Bob (100.00 EGP each = 500.00 EGP)
    // 5 concurrent Bob -> Alice (60.00 EGP each = 300.00 EGP)
    const aliceToBob = Array.from({ length: 5 }, (_, idx) =>
      request(app.getHttpServer())
        .post('/api/v1/transfers')
        .set('Authorization', `Bearer ${alice.accessToken}`)
        .set('Idempotency-Key', `ab-${idx}-${randomUUID()}`)
        .send({ recipientWalletId: bob.walletId, amount: 10_000 }),
    );

    const bobToAlice = Array.from({ length: 5 }, (_, idx) =>
      request(app.getHttpServer())
        .post('/api/v1/transfers')
        .set('Authorization', `Bearer ${bob.accessToken}`)
        .set('Idempotency-Key', `ba-${idx}-${randomUUID()}`)
        .send({ recipientWalletId: alice.walletId, amount: 6_000 }),
    );

    const responses = await Promise.all([...aliceToBob, ...bobToAlice]);

    // Every single opposing transfer must succeed with 0 deadlocks
    for (const res of responses) {
      expect(res.status).toBe(201);
    }

    const [aliceWallet, bobWallet] = await Promise.all([
      prisma.wallet.findUniqueOrThrow({ where: { id: alice.walletId } }),
      prisma.wallet.findUniqueOrThrow({ where: { id: bob.walletId } }),
    ]);

    // Alice: 100,000 - 50,000 + 30,000 = 80,000
    // Bob:   100,000 + 50,000 - 30,000 = 120,000
    expect(aliceWallet.balance).toBe(80_000n);
    expect(bobWallet.balance).toBe(120_000n);

    await assertWalletLedgerInvariant(alice.walletId);
    await assertWalletLedgerInvariant(bob.walletId);
  });
});
