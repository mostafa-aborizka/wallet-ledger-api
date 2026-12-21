import { BadRequestException } from '@nestjs/common';
import { hashTransferPayload, validateIdempotencyKey } from './idempotency.util';

describe('idempotency.util', () => {
  it('accepts valid 16-128 char keys and trims whitespace', () => {
    const key = '550e8400-e29b-41d4-a716-446655440000';
    expect(validateIdempotencyKey(`  ${key}  `)).toBe(key);
  });

  it('rejects missing, too-short, or invalid-char keys', () => {
    expect(() => validateIdempotencyKey(undefined)).toThrow(BadRequestException);
    expect(() => validateIdempotencyKey('short-key')).toThrow(BadRequestException);
    expect(() => validateIdempotencyKey('invalid spaces inside key 12345')).toThrow(
      BadRequestException,
    );
  });

  it('produces identical hashes for identical payloads and distinct hashes on any change', () => {
    const base = {
      senderWalletId: 'a',
      recipientWalletId: 'b',
      amount: 25000n,
      currency: 'EGP',
      note: 'Rent',
    };

    const h1 = hashTransferPayload(base);
    const h2 = hashTransferPayload({ ...base });
    const hDiffAmount = hashTransferPayload({ ...base, amount: 25001n });
    const hDiffRecipient = hashTransferPayload({ ...base, recipientWalletId: 'c' });

    expect(h1).toHaveLength(64);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(hDiffAmount);
    expect(h1).not.toBe(hDiffRecipient);
  });
});
