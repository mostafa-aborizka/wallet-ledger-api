import { signWebhookPayload, verifyWebhookSignature } from './webhook-signature.util';

describe('webhook-signature.util', () => {
  const secret = 'test-webhook-signing-secret-at-least-32-chars';
  const rawBody = Buffer.from(JSON.stringify({ eventId: 'evt_1', amount: 50000 }), 'utf8');

  it('verifies a validly signed webhook within the replay tolerance window', () => {
    const now = 1_750_000_000;
    const signature = signWebhookPayload(rawBody, now - 30, secret);

    const result = verifyWebhookSignature({
      rawBody,
      timestampHeader: String(now - 30),
      signatureHeader: signature,
      secret,
      nowSeconds: now,
    });

    expect(result).toEqual({ valid: true });
  });

  it('rejects tampered payload bytes even if signature format matches', () => {
    const now = 1_750_000_000;
    const signature = signWebhookPayload(rawBody, now, secret);
    const tamperedBody = Buffer.from(JSON.stringify({ eventId: 'evt_1', amount: 999999 }), 'utf8');

    const result = verifyWebhookSignature({
      rawBody: tamperedBody,
      timestampHeader: String(now),
      signatureHeader: signature,
      secret,
      nowSeconds: now,
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/Invalid webhook signature/i);
  });

  it('rejects expired timestamps (> 5 min old) to block replay attacks', () => {
    const now = 1_750_000_000;
    const oldTimestamp = now - 301;
    const signature = signWebhookPayload(rawBody, oldTimestamp, secret);

    const result = verifyWebhookSignature({
      rawBody,
      timestampHeader: String(oldTimestamp),
      signatureHeader: signature,
      secret,
      nowSeconds: now,
    });

    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/replay tolerance/i);
  });

  it('rejects if timestamp header was altered after signing', () => {
    const now = 1_750_000_000;
    const signature = signWebhookPayload(rawBody, now - 400, secret);

    const result = verifyWebhookSignature({
      rawBody,
      timestampHeader: String(now),
      signatureHeader: signature,
      secret,
      nowSeconds: now,
    });

    expect(result.valid).toBe(false);
  });
});
