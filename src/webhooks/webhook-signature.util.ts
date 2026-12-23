import { createHmac, timingSafeEqual } from 'node:crypto';

export const WEBHOOK_SIGNATURE_PREFIX = 'sha256=';
export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300; // 5 minutes
export const DEFAULT_WEBHOOK_FUTURE_SKEW_SECONDS = 60; // 1 minute

/**
 * Computes an HMAC-SHA256 webhook signature over "${timestamp}.${rawBody}".
 * Including the timestamp in the signed payload binds it cryptographically,
 * preventing an attacker from modifying X-Webhook-Timestamp on a captured request.
 */
export function signWebhookPayload(
  rawBody: Buffer | string,
  timestampSeconds: number,
  secret: string,
): string {
  const bodyBuffer = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
  const prefix = Buffer.from(`${timestampSeconds}.`, 'utf8');
  const signedBytes = Buffer.concat([prefix, bodyBuffer]);
  const digestHex = createHmac('sha256', secret).update(signedBytes).digest('hex');
  return `${WEBHOOK_SIGNATURE_PREFIX}${digestHex}`;
}

export interface WebhookVerificationResult {
  valid: boolean;
  reason?: string;
}

/**
 * Verifies timestamp freshness (replay window) and HMAC-SHA256 signature
 * using constant-time comparison (crypto.timingSafeEqual).
 */
export function verifyWebhookSignature(params: {
  rawBody: Buffer | undefined;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  secret: string;
  nowSeconds?: number;
  toleranceSeconds?: number;
  futureSkewSeconds?: number;
}): WebhookVerificationResult {
  const {
    rawBody,
    timestampHeader,
    signatureHeader,
    secret,
    nowSeconds = Math.floor(Date.now() / 1000),
    toleranceSeconds = DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
    futureSkewSeconds = DEFAULT_WEBHOOK_FUTURE_SKEW_SECONDS,
  } = params;

  if (!rawBody || rawBody.length === 0) {
    return { valid: false, reason: 'Missing raw request body' };
  }

  if (!timestampHeader || !/^\d+$/.test(timestampHeader.trim())) {
    return { valid: false, reason: 'Missing or invalid X-Webhook-Timestamp header' };
  }

  const timestampSeconds = Number.parseInt(timestampHeader.trim(), 10);
  if (!Number.isSafeInteger(timestampSeconds)) {
    return { valid: false, reason: 'Invalid X-Webhook-Timestamp header' };
  }

  const ageSeconds = nowSeconds - timestampSeconds;
  if (ageSeconds > toleranceSeconds) {
    return { valid: false, reason: 'Webhook timestamp outside replay tolerance window' };
  }
  if (ageSeconds < -futureSkewSeconds) {
    return { valid: false, reason: 'Webhook timestamp too far in the future' };
  }

  if (!signatureHeader || !signatureHeader.startsWith(WEBHOOK_SIGNATURE_PREFIX)) {
    return { valid: false, reason: 'Missing or malformed X-Webhook-Signature header' };
  }

  const providedHex = signatureHeader.slice(WEBHOOK_SIGNATURE_PREFIX.length).trim();
  if (!/^[0-9a-f]{64}$/i.test(providedHex)) {
    return { valid: false, reason: 'Malformed webhook signature digest' };
  }

  const expectedSignature = signWebhookPayload(rawBody, timestampSeconds, secret);
  const expectedHex = expectedSignature.slice(WEBHOOK_SIGNATURE_PREFIX.length);

  const providedBuf = Buffer.from(providedHex.toLowerCase(), 'hex');
  const expectedBuf = Buffer.from(expectedHex.toLowerCase(), 'hex');

  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    return { valid: false, reason: 'Invalid webhook signature' };
  }

  return { valid: true };
}
