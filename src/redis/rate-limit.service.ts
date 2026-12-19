import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { RedisService } from './redis.service';

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
}

/**
 * Atomic Redis Lua script implementing a sliding-window log rate limiter.
 *
 * KEYS[1]: Sorted set key for this subject + route
 * ARGV[1]: Current timestamp in milliseconds
 * ARGV[2]: Window duration in milliseconds
 * ARGV[3]: Maximum allowed requests within the window
 * ARGV[4]: Unique member ID for this request
 *
 * Returns: { allowed (1|0), currentCount, retryAfterMs }
 */
const SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]

local windowStart = now - windowMs
redis.call('ZREMRANGEBYSCORE', key, '-inf', windowStart)

local count = redis.call('ZCARD', key)
if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local retryAfterMs = windowMs
  if oldest[2] then
    retryAfterMs = math.max(1, (tonumber(oldest[2]) + windowMs) - now)
  end
  return {0, count, retryAfterMs}
end

redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, windowMs)
return {1, count + 1, 0}
`;

@Injectable()
export class RateLimitService {
  constructor(private readonly redisService: RedisService) {}

  async consume(
    key: string,
    limit: number,
    windowSeconds: number,
  ): Promise<RateLimitResult> {
    const client = this.redisService.getClient();
    const now = Date.now();
    const windowMs = windowSeconds * 1000;
    const member = `${now}:${randomUUID()}`;

    const [allowedFlag, currentCount, retryAfterMs] = (await client.eval(
      SLIDING_WINDOW_LUA,
      1,
      key,
      now.toString(),
      windowMs.toString(),
      limit.toString(),
      member,
    )) as [number, number, number];

    const allowed = allowedFlag === 1;
    return {
      allowed,
      limit,
      remaining: Math.max(0, limit - currentCount),
      retryAfterSeconds: allowed ? 0 : Math.ceil(retryAfterMs / 1000),
    };
  }
}
