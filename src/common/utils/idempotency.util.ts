import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';

const IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9._:-]{16,128}$/;

/**
 * Validates the Idempotency-Key header (16-128 URL-safe chars, e.g. UUIDv4).
 */
export function validateIdempotencyKey(rawKey: string | undefined): string {
  const key = rawKey?.trim();
  if (!key) {
    throw new BadRequestException('Missing required Idempotency-Key header');
  }

  if (!IDEMPOTENCY_KEY_REGEX.test(key)) {
    throw new BadRequestException(
      'Idempotency-Key must be 16-128 characters using letters, numbers, ".", "_", ":", or "-"',
    );
  }

  return key;
}

/**
 * Produces a deterministic SHA-256 hash of a canonical transfer request
 * so reusing an Idempotency-Key with a different payload can be rejected with 409.
 */
export function hashTransferPayload(payload: {
  senderWalletId: string;
  recipientWalletId: string;
  amount: bigint;
  currency: string;
  note: string | null;
}): string {
  const canonical = JSON.stringify({
    senderWalletId: payload.senderWalletId,
    recipientWalletId: payload.recipientWalletId,
    amount: payload.amount.toString(),
    currency: payload.currency,
    note: payload.note,
  });

  return createHash('sha256').update(canonical).digest('hex');
}
