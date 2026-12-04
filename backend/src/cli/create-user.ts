/**
 * Creates a user, or resets an existing user's password.
 *
 *   npm run user:create -- --email admin@example.com
 *   npm run user:create -- --email admin@example.com --reset-password
 *
 * The password is read from a hidden prompt, or from the first line of
 * stdin when stdin is not a terminal. It is never accepted as an argument,
 * so it does not end up in shell history or process listings.
 */
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { pino } from 'pino';
import { z } from 'zod';
import { hashPassword, passwordPolicyError } from '../auth/passwords.js';
import { createUser, findUserByEmail, setUserPassword } from '../auth/store.js';
import { createPool } from '../db/pool.js';

/** Reads a line from the terminal without echoing it. */
function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    let value = '';
    process.stdout.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const finish = (err?: Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      process.stdout.write('\n');
      if (err) reject(err);
      else resolve(value);
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') return finish();
        if (char === '\u0003') return finish(new Error('Cancelled.'));
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else value += char;
      }
    };
    stdin.on('data', onData);
  });
}

async function readFirstLine(): Promise<string> {
  const rl = createInterface({ input: process.stdin });
  for await (const line of rl) {
    rl.close();
    return line;
  }
  return '';
}

async function readPassword(): Promise<string> {
  if (!process.stdin.isTTY) return readFirstLine();
  const first = await readHidden('Password: ');
  const second = await readHidden('Repeat password: ');
  if (first !== second) throw new Error('Passwords do not match.');
  return first;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      email: { type: 'string' },
      'reset-password': { type: 'boolean', default: false },
    },
  });
  const email = z.email().max(254).safeParse(values.email?.trim());
  if (!email.success) throw new Error('Pass a valid --email.');

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is not set.');

  const password = await readPassword();
  const policyError = passwordPolicyError(password);
  if (policyError) throw new Error(policyError);

  const logger = pino({ level: 'silent' });
  const pool = createPool({ databaseUrl, max: 1 }, logger);
  try {
    const existing = await findUserByEmail(pool, email.data);
    const passwordHash = await hashPassword(password);
    if (existing) {
      if (!values['reset-password']) {
        throw new Error('A user with that email exists. Add --reset-password to change it.');
      }
      await setUserPassword(pool, existing.id, passwordHash, { revokeSessions: true });
      console.log(`Password reset for ${existing.email}. Their sessions were signed out.`);
    } else {
      const user = await createUser(pool, email.data, passwordHash);
      console.log(`Created user ${user.email}.`);
    }
  } finally {
    await pool.end();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : 'Failed to create user.');
  process.exitCode = 1;
});
