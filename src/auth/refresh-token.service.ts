import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { RedisService } from '../redis/redis.service';

export interface IssuedRefreshToken {
  token: string;
  familyId: string;
  jti: string;
  expiresInSeconds: number;
}

export interface RotatedRefreshToken extends IssuedRefreshToken {
  userId: string;
}

interface ParsedRefreshToken {
  familyId: string;
  jti: string;
  secret: string;
}

/**
 * Atomic Lua script to verify a refresh token and transition status: active -> used.
 * Prevents concurrent rotation races and detects reuse of already-rotated tokens.
 *
 * KEYS[1]: auth:rt:<jti>
 * KEYS[2]: auth:family_revoked:<familyId>
 * ARGV[1]: SHA-256 hash of raw refresh token
 * ARGV[2]: familyId extracted from raw token
 */
const CONSUME_REFRESH_TOKEN_LUA = `
if redis.call('EXISTS', KEYS[2]) == 1 then
  return {'FAMILY_REVOKED'}
end

local status = redis.call('HGET', KEYS[1], 'status')
if not status then
  return {'NOT_FOUND'}
end

local storedHash = redis.call('HGET', KEYS[1], 'hash')
local storedFamilyId = redis.call('HGET', KEYS[1], 'familyId')
if storedHash ~= ARGV[1] or storedFamilyId ~= ARGV[2] then
  return {'INVALID'}
end

if status == 'used' then
  return {'REUSE_DETECTED'}
end

local userId = redis.call('HGET', KEYS[1], 'userId')
redis.call('HSET', KEYS[1], 'status', 'used')
return {'OK', userId}
`;

@Injectable()
export class RefreshTokenService {
  private readonly logger = new Logger(RefreshTokenService.name);
  private readonly ttlSeconds: number;

  constructor(
    private readonly redisService: RedisService,
    private readonly configService: ConfigService,
  ) {
    this.ttlSeconds = this.configService.get<number>('JWT_REFRESH_TTL_SECONDS', 604800);
  }

  async issueNewFamily(userId: string): Promise<IssuedRefreshToken> {
    const familyId = randomUUID();
    return this.issueInFamily(userId, familyId);
  }

  async rotate(rawToken: string): Promise<RotatedRefreshToken> {
    const parsed = this.parseToken(rawToken);
    if (!parsed) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    const tokenHash = this.hashToken(rawToken);
    const client = this.redisService.getClient();

    const result = (await client.eval(
      CONSUME_REFRESH_TOKEN_LUA,
      2,
      this.tokenKey(parsed.jti),
      this.revokedFamilyKey(parsed.familyId),
      tokenHash,
      parsed.familyId,
    )) as [string, string?];

    const [outcome, userId] = result;

    if (outcome === 'REUSE_DETECTED') {
      this.logger.warn(`Refresh token reuse detected for family=${parsed.familyId}; revoking family`);
      await this.revokeFamily(parsed.familyId);
      throw new UnauthorizedException('Refresh token reuse detected; session revoked');
    }

    if (outcome !== 'OK' || !userId) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    const next = await this.issueInFamily(userId, parsed.familyId);
    return { ...next, userId };
  }

  async revokeByToken(rawToken: string): Promise<void> {
    const parsed = this.parseToken(rawToken);
    if (!parsed) {
      return;
    }

    const client = this.redisService.getClient();
    const storedHash = await client.hget(this.tokenKey(parsed.jti), 'hash');
    if (storedHash && storedHash === this.hashToken(rawToken)) {
      await this.revokeFamily(parsed.familyId);
    }
  }

  async revokeFamily(familyId: string): Promise<void> {
    const client = this.redisService.getClient();
    const famKey = this.familyKey(familyId);
    const members = await client.smembers(famKey);

    const pipeline = client.pipeline();
    for (const jti of members) {
      pipeline.del(this.tokenKey(jti));
    }
    pipeline.del(famKey);
    pipeline.set(this.revokedFamilyKey(familyId), '1', 'EX', this.ttlSeconds);
    await pipeline.exec();
  }

  private async issueInFamily(userId: string, familyId: string): Promise<IssuedRefreshToken> {
    const jti = randomUUID();
    const secret = randomBytes(32).toString('base64url');
    const token = `${familyId}.${jti}.${secret}`;
    const hash = this.hashToken(token);

    const client = this.redisService.getClient();
    const pipeline = client.pipeline();
    pipeline.hset(this.tokenKey(jti), {
      userId,
      familyId,
      hash,
      status: 'active',
    });
    pipeline.expire(this.tokenKey(jti), this.ttlSeconds);
    pipeline.sadd(this.familyKey(familyId), jti);
    pipeline.expire(this.familyKey(familyId), this.ttlSeconds);
    await pipeline.exec();

    return {
      token,
      familyId,
      jti,
      expiresInSeconds: this.ttlSeconds,
    };
  }

  private parseToken(rawToken: string): ParsedRefreshToken | null {
    const parts = rawToken.split('.');
    if (parts.length !== 3) {
      return null;
    }

    const [familyId, jti, secret] = parts;
    if (!familyId || !jti || !secret) {
      return null;
    }

    return { familyId, jti, secret };
  }

  private hashToken(rawToken: string): string {
    return createHash('sha256').update(rawToken).digest('hex');
  }

  private tokenKey(jti: string): string {
    return `auth:rt:${jti}`;
  }

  private familyKey(familyId: string): string {
    return `auth:family:${familyId}`;
  }

  private revokedFamilyKey(familyId: string): string {
    return `auth:family_revoked:${familyId}`;
  }
}
