import { BadRequestException } from '@nestjs/common';

export interface LedgerCursor {
  createdAt: Date;
  id: string;
}

interface RawLedgerCursorPayload {
  c: string;
  i: string;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Encodes a composite (createdAt, id) keyset cursor into an opaque base64url string.
 */
export function encodeLedgerCursor(cursor: LedgerCursor): string {
  const payload: RawLedgerCursorPayload = {
    c: cursor.createdAt.toISOString(),
    i: cursor.id,
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

/**
 * Decodes and strictly validates an opaque composite cursor token.
 * Throws 400 Bad Request if malformed or tampered with.
 */
export function decodeLedgerCursor(rawCursor: string): LedgerCursor {
  try {
    const decoded = Buffer.from(rawCursor, 'base64url').toString('utf8');
    const parsed = JSON.parse(decoded) as Partial<RawLedgerCursorPayload>;

    if (typeof parsed.c !== 'string' || typeof parsed.i !== 'string') {
      throw new BadRequestException('Invalid pagination cursor');
    }

    if (!UUID_REGEX.test(parsed.i)) {
      throw new BadRequestException('Invalid pagination cursor');
    }

    const createdAt = new Date(parsed.c);
    if (Number.isNaN(createdAt.getTime())) {
      throw new BadRequestException('Invalid pagination cursor');
    }

    return { createdAt, id: parsed.i };
  } catch (error) {
    if (error instanceof BadRequestException) {
      throw error;
    }
    throw new BadRequestException('Invalid pagination cursor');
  }
}
