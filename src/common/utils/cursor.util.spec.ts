import { BadRequestException } from '@nestjs/common';
import { decodeLedgerCursor, encodeLedgerCursor } from './cursor.util';

describe('cursor.util', () => {
  it('round-trips a valid composite (createdAt, id) cursor cleanly', () => {
    const createdAt = new Date('2026-12-19T18:30:00.123Z');
    const id = '550e8400-e29b-41d4-a716-446655440000';

    const encoded = encodeLedgerCursor({ createdAt, id });
    const decoded = decodeLedgerCursor(encoded);

    expect(decoded.createdAt.toISOString()).toBe(createdAt.toISOString());
    expect(decoded.id).toBe(id);
  });

  it('rejects malformed, non-JSON, invalid-date, and non-UUID cursors with BadRequestException', () => {
    expect(() => decodeLedgerCursor('not-valid-json')).toThrow(BadRequestException);

    const badDate = Buffer.from(
      JSON.stringify({ c: 'not-a-date', i: '550e8400-e29b-41d4-a716-446655440000' }),
    ).toString('base64url');
    expect(() => decodeLedgerCursor(badDate)).toThrow(BadRequestException);

    const badUuid = Buffer.from(
      JSON.stringify({ c: '2026-12-19T18:30:00.123Z', i: 'not-a-uuid' }),
    ).toString('base64url');
    expect(() => decodeLedgerCursor(badUuid)).toThrow(BadRequestException);
  });
});
