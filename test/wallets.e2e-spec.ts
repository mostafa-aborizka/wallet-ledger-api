import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { LedgerTransactionType } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { GlobalExceptionFilter } from '../src/common/filters/http-exception.filter';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';

describe('Wallets & Cursor-Paginated Ledger (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let redis: RedisService;

  const createdUserIds: string[] = [];
  const createdTransactionIds: string[] = [];

  const clearRateLimitKeys = async () => {
    const client = redis.getClient();
    const keys = await client.keys('rl:auth:*');
    if (keys.length > 0) {
      await client.del(...keys);
    }
  };

  const registerUser = async (name: string) => {
    await clearRateLimitKeys();
    const email = `wallets-${randomUUID()}@wallet-ledger.test`;
    const res = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        email,
        fullName: name,
        password: 'StrongPassword123!',
      })
      .expect(201);

    createdUserIds.push(res.body.user.id);
    return {
      userId: res.body.user.id as string,
      walletId: res.body.user.walletId as string,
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
  });

  afterAll(async () => {
    await clearRateLimitKeys();
    if (createdTransactionIds.length > 0) {
      await prisma.ledgerEntry.deleteMany({
        where: { transactionId: { in: createdTransactionIds } },
      });
      await prisma.ledgerTransaction.deleteMany({
        where: { id: { in: createdTransactionIds } },
      });
    }
    if (createdUserIds.length > 0) {
      await prisma.wallet.deleteMany({
        where: { userId: { in: createdUserIds } },
      });
      await prisma.user.deleteMany({
        where: { id: { in: createdUserIds } },
      });
    }
    await app.close();
  });

  it('requires authentication and returns only the caller wallet summary', async () => {
    await request(app.getHttpServer()).get('/api/v1/wallets/me').expect(401);

    const alice = await registerUser('Alice Wallets');

    const res = await request(app.getHttpServer())
      .get('/api/v1/wallets/me')
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .expect(200);

    expect(res.body).toEqual(
      expect.objectContaining({
        id: alice.walletId,
        currency: 'EGP',
        balance: '0',
        formattedBalance: '0.00',
      }),
    );
  });

  it('paginates deterministically with composite cursor (even on identical timestamps) and supports filters', async () => {
    const alice = await registerUser('Alice Ledger');
    const bob = await registerUser('Bob Ledger');

    // Create 5 balanced transactions for Alice, with 3 sharing the exact same timestamp
    const tOld = new Date('2026-12-10T10:00:00.000Z');
    const tSame = new Date('2026-12-15T12:00:00.000Z');
    const tNew = new Date('2026-12-18T15:30:00.000Z');

    const specs: Array<{
      type: LedgerTransactionType;
      amount: bigint;
      createdAt: Date;
      description: string;
    }> = [
      { type: LedgerTransactionType.DEPOSIT, amount: 100000n, createdAt: tOld, description: 'Initial top-up' },
      { type: LedgerTransactionType.TRANSFER, amount: -10000n, createdAt: tSame, description: 'Same-ts transfer 1' },
      { type: LedgerTransactionType.TRANSFER, amount: -20000n, createdAt: tSame, description: 'Same-ts transfer 2' },
      { type: LedgerTransactionType.DEPOSIT, amount: 50000n, createdAt: tSame, description: 'Same-ts deposit 3' },
      { type: LedgerTransactionType.TRANSFER, amount: -5000n, createdAt: tNew, description: 'Latest transfer' },
    ];

    let runningBalance = 0n;
    const expectedEntryIds: string[] = [];

    for (const spec of specs) {
      runningBalance += spec.amount;
      const tx = await prisma.ledgerTransaction.create({
        data: {
          type: spec.type,
          reference: `test-ref-${randomUUID()}`,
          description: spec.description,
          createdAt: spec.createdAt,
        },
      });
      createdTransactionIds.push(tx.id);

      const aliceEntry = await prisma.ledgerEntry.create({
        data: {
          transactionId: tx.id,
          walletId: alice.walletId,
          amount: spec.amount,
          balanceAfter: runningBalance,
          createdAt: spec.createdAt,
        },
      });
      expectedEntryIds.push(aliceEntry.id);

      // Counter-entry on Bob so every transaction sums to 0
      await prisma.ledgerEntry.create({
        data: {
          transactionId: tx.id,
          walletId: bob.walletId,
          amount: -spec.amount,
          balanceAfter: 0n,
          createdAt: spec.createdAt,
        },
      });
    }

    await prisma.wallet.update({
      where: { id: alice.walletId },
      data: { balance: runningBalance },
    });

    // Verify GET /wallets/me reflects updated balance (1150.00 EGP = 115000 piasters)
    const walletRes = await request(app.getHttpServer())
      .get('/api/v1/wallets/me')
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .expect(200);
    expect(walletRes.body.balance).toBe('115000');
    expect(walletRes.body.formattedBalance).toBe('1150.00');

    // Walk all pages with limit=2 (must yield 2 + 2 + 1 = 5 unique entries, zero duplicates/skips)
    const collectedIds: string[] = [];
    let cursor: string | null = null;
    let pageCount = 0;

    do {
      const url: string = cursor
        ? `/api/v1/wallets/me/transactions?limit=2&cursor=${encodeURIComponent(cursor)}`
        : '/api/v1/wallets/me/transactions?limit=2';

      const pageRes = await request(app.getHttpServer())
        .get(url)
        .set('Authorization', `Bearer ${alice.accessToken}`)
        .expect(200);

      const pageBody = pageRes.body as {
        items: Array<{ entryId: string }>;
        pageInfo: { hasMore: boolean; nextCursor: string | null };
      };

      pageCount += 1;
      for (const item of pageBody.items) {
        collectedIds.push(item.entryId);
      }

      if (pageCount < 3) {
        expect(pageBody.pageInfo.hasMore).toBe(true);
        expect(pageBody.pageInfo.nextCursor).toEqual(expect.any(String));
      } else {
        expect(pageBody.pageInfo.hasMore).toBe(false);
        expect(pageBody.pageInfo.nextCursor).toBeNull();
      }

      cursor = pageBody.pageInfo.nextCursor;
    } while (cursor);

    expect(pageCount).toBe(3);
    expect(collectedIds).toHaveLength(5);
    expect(new Set(collectedIds)).toEqual(new Set(expectedEntryIds));

    // Filter by type=DEPOSIT -> exactly 2 entries
    const depositRes = await request(app.getHttpServer())
      .get('/api/v1/wallets/me/transactions?type=DEPOSIT')
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .expect(200);
    expect(depositRes.body.items).toHaveLength(2);
    expect(depositRes.body.items.every((i: { type: string }) => i.type === 'DEPOSIT')).toBe(true);
    expect(depositRes.body.items.every((i: { direction: string }) => i.direction === 'CREDIT')).toBe(
      true,
    );

    // Filter by date range [2026-12-15, 2026-12-16] -> exactly the 3 same-timestamp entries
    const rangeRes = await request(app.getHttpServer())
      .get(
        '/api/v1/wallets/me/transactions?from=2026-12-15T00:00:00Z&to=2026-12-16T00:00:00Z',
      )
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .expect(200);
    expect(rangeRes.body.items).toHaveLength(3);

    // Invalid cursor -> 400
    await request(app.getHttpServer())
      .get('/api/v1/wallets/me/transactions?cursor=not-a-valid-cursor')
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .expect(400);

    // Invalid date range (from > to) -> 400
    await request(app.getHttpServer())
      .get(
        '/api/v1/wallets/me/transactions?from=2026-12-20T00:00:00Z&to=2026-12-10T00:00:00Z',
      )
      .set('Authorization', `Bearer ${alice.accessToken}`)
      .expect(400);
  });
});
