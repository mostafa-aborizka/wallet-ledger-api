import { hashPassword, verifyPassword } from './password.util';

describe('password.util', () => {
  it('hashes with a unique random salt and verifies matching password', async () => {
    const hash1 = await hashPassword('SuperSecret123!');
    const hash2 = await hashPassword('SuperSecret123!');

    expect(hash1).not.toBe(hash2);
    expect(hash1.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('SuperSecret123!', hash1)).toBe(true);
    expect(await verifyPassword('WrongPassword123!', hash1)).toBe(false);
  });

  it('returns false for malformed stored hashes', async () => {
    expect(await verifyPassword('anything', 'invalid-hash')).toBe(false);
  });
});
