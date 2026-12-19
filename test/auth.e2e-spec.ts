import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { GlobalExceptionFilter } from '../src/common/filters/http-exception.filter';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';

describe('Auth & Redis Security (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let redis: RedisService;
  const createdEmails: string[] = [];

  const uniqueEmail = () => {
    const email = `test-${randomUUID()}@wallet-ledger.test`;
    createdEmails.push(email);
    return email;
  };

  const clearAuthRateLimitKeys = async () => {
    const client = redis.getClient();
    const keys = await client.keys('rl:auth:*');
    if (keys.length > 0) {
      await client.del(...keys);
    }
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

  beforeEach(async () => {
    await clearAuthRateLimitKeys();
  });

  afterAll(async () => {
    await clearAuthRateLimitKeys();
    if (createdEmails.length > 0) {
      const users = await prisma.user.findMany({
        where: { email: { in: createdEmails } },
        select: { id: true },
      });
      const userIds = users.map((u) => u.id);
      if (userIds.length > 0) {
        await prisma.wallet.deleteMany({ where: { userId: { in: userIds } } });
        await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      }
    }
    await app.close();
  });

  it('registers a user, atomically provisions an EGP wallet, and rejects duplicate emails', async () => {
    const email = uniqueEmail();

    const registerRes = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        email,
        fullName: 'Alice Hassan',
        password: 'StrongPassword123!',
      })
      .expect(201);

    expect(registerRes.body.accessToken).toEqual(expect.any(String));
    expect(registerRes.body.refreshToken).toEqual(expect.any(String));
    expect(registerRes.body.tokenType).toBe('Bearer');
    expect(registerRes.body.user).toEqual(
      expect.objectContaining({
        email,
        fullName: 'Alice Hassan',
        role: 'USER',
        walletId: expect.any(String),
      }),
    );

    // Verify wallet exists in PostgreSQL with 0 balance
    const wallet = await prisma.wallet.findUnique({
      where: { id: registerRes.body.user.walletId },
    });
    expect(wallet).not.toBeNull();
    expect(wallet?.currency).toBe('EGP');
    expect(wallet?.type).toBe('USER');
    expect(wallet?.balance).toBe(0n);

    // Duplicate email (case-insensitive) must return 409
    await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        email: email.toUpperCase(),
        fullName: 'Duplicate Alice',
        password: 'StrongPassword123!',
      })
      .expect(409);

    // Access token works on GET /api/v1/auth/me
    const meRes = await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${registerRes.body.accessToken}`)
      .expect(200);

    expect(meRes.body).toEqual(
      expect.objectContaining({
        email,
        wallet: {
          id: registerRes.body.user.walletId,
          currency: 'EGP',
          balance: '0',
        },
      }),
    );

    // Missing or tampered token returns 401
    await request(app.getHttpServer()).get('/api/v1/auth/me').expect(401);
    await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Authorization', 'Bearer invalid.jwt.token')
      .expect(401);
  });

  it('authenticates on login and rejects invalid credentials', async () => {
    const email = uniqueEmail();

    await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        email,
        fullName: 'Bob Mansour',
        password: 'BobPassword123!',
      })
      .expect(201);

    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({
        email,
        password: 'BobPassword123!',
      })
      .expect(200);

    expect(loginRes.body.accessToken).toEqual(expect.any(String));
    expect(loginRes.body.refreshToken).toEqual(expect.any(String));

    await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({
        email,
        password: 'WrongPassword!',
      })
      .expect(401);

    await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({
        email: 'nobody@wallet-ledger.test',
        password: 'AnyPassword123!',
      })
      .expect(401);
  });

  it('rotates refresh tokens and revokes entire session family on token reuse', async () => {
    const email = uniqueEmail();

    const registerRes = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        email,
        fullName: 'Omar Tarek',
        password: 'OmarPassword123!',
      })
      .expect(201);

    const token1: string = registerRes.body.refreshToken;
    const [, jti1] = token1.split('.');

    // Verify Redis stores SHA-256 hash, never the raw token
    const storedHash = await redis.getClient().hget(`auth:rt:${jti1}`, 'hash');
    expect(storedHash).toBeTruthy();
    expect(storedHash).not.toBe(token1);
    expect(storedHash).toHaveLength(64);

    // 1. Legitimate rotation: token1 -> token2
    const refreshRes = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: token1 })
      .expect(200);

    const token2: string = refreshRes.body.refreshToken;
    expect(token2).not.toBe(token1);

    // 2. Attacker replays already-used token1 -> 401 + family revoked
    await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: token1 })
      .expect(401);

    // 3. Even the legitimately issued token2 in the same family is now revoked -> 401
    await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: token2 })
      .expect(401);
  });

  it('revokes refresh token family on logout', async () => {
    const email = uniqueEmail();

    const registerRes = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        email,
        fullName: 'Sara Adel',
        password: 'SaraPassword123!',
      })
      .expect(201);

    const refreshToken: string = registerRes.body.refreshToken;

    await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .send({ refreshToken })
      .expect(204);

    await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .send({ refreshToken })
      .expect(401);
  });

  it('enforces Redis sliding-window rate limiting with 429 and Retry-After header', async () => {
    // /auth/register limit is 5 requests per 60s per IP
    for (let i = 0; i < 5; i++) {
      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/register')
        .send({
          email: uniqueEmail(),
          fullName: `Rate User ${i}`,
          password: 'ValidPassword123!',
        })
        .expect(201);

      expect(res.headers['x-ratelimit-limit']).toBe('5');
      expect(res.headers['x-ratelimit-remaining']).toBe(String(4 - i));
    }

    const blockedRes = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        email: uniqueEmail(),
        fullName: 'Blocked User',
        password: 'ValidPassword123!',
      })
      .expect(429);

    expect(blockedRes.headers['x-ratelimit-remaining']).toBe('0');
    expect(Number(blockedRes.headers['retry-after'])).toBeGreaterThan(0);
  });
});
