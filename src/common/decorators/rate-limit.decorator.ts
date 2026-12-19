import { SetMetadata } from '@nestjs/common';

export const RATE_LIMIT_METADATA_KEY = 'rate_limit_options';

export interface RateLimitOptions {
  /** Maximum requests allowed within windowSeconds */
  limit: number;
  /** Sliding window length in seconds */
  windowSeconds: number;
  /** Logical bucket prefix (e.g. "auth:login", "transfers:create") */
  keyPrefix: string;
  /** Identify caller by authenticated userId or client IP */
  scope?: 'ip' | 'user';
}

export const RateLimit = (options: RateLimitOptions) =>
  SetMetadata(RATE_LIMIT_METADATA_KEY, options);
