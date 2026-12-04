import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decryptSecret, encryptSecret, secretContext } from './crypto.js';

describe('secret encryption', () => {
  const key = randomBytes(32);
  const context = secretContext('user-1', 'source-1');

  it('round-trips and never stores the plaintext', () => {
    const payload = encryptSecret(key, 'Bearer abc123', context);
    expect(payload.includes(Buffer.from('abc123'))).toBe(false);
    expect(decryptSecret(key, payload, context)).toBe('Bearer abc123');
  });

  it('uses a fresh IV each time', () => {
    expect(encryptSecret(key, 'x', context).equals(encryptSecret(key, 'x', context))).toBe(false);
  });

  it('fails with another key, another row or tampered data', () => {
    const payload = encryptSecret(key, 'secret', context);
    expect(() => decryptSecret(randomBytes(32), payload, context)).toThrow();
    expect(() => decryptSecret(key, payload, secretContext('user-2', 'source-1'))).toThrow();
    const tampered = Buffer.from(payload);
    tampered[tampered.length - 1]! ^= 1;
    expect(() => decryptSecret(key, tampered, context)).toThrow();
    expect(() => decryptSecret(key, Buffer.from([1, 2, 3]), context)).toThrow();
  });
});
