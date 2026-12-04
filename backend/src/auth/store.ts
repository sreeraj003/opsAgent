import type { Pool } from '../db/pool.js';

export type AuthUser = { id: string; email: string };

export type UserWithHash = AuthUser & { passwordHash: string };

export type SessionRecord = {
  id: string;
  user: AuthUser;
  lastSeenAt: Date;
};

/** Normalizes an email for storage and lookup. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function findUserByEmail(pool: Pool, email: string): Promise<UserWithHash | null> {
  const { rows } = await pool.query<{ id: string; email: string; password_hash: string }>(
    'SELECT id, email, password_hash FROM users WHERE lower(email) = $1',
    [normalizeEmail(email)],
  );
  const row = rows[0];
  return row ? { id: row.id, email: row.email, passwordHash: row.password_hash } : null;
}

export async function createUser(
  pool: Pool,
  email: string,
  passwordHash: string,
): Promise<AuthUser> {
  const { rows } = await pool.query<AuthUser>(
    'INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email',
    [normalizeEmail(email), passwordHash],
  );
  return rows[0]!;
}

/** Sets a new password and revokes every session of the user. */
export async function setUserPassword(
  pool: Pool,
  userId: string,
  passwordHash: string,
  { revokeSessions }: { revokeSessions: boolean },
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1',
      [userId, passwordHash],
    );
    if (revokeSessions) {
      await client.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function recordLogin(pool: Pool, userId: string): Promise<void> {
  await pool.query('UPDATE users SET last_login_at = now() WHERE id = $1', [userId]);
}

export async function createSession(
  pool: Pool,
  userId: string,
  tokenHash: Buffer,
  ttlMs: number,
): Promise<void> {
  await pool.query(
    `INSERT INTO sessions (token_hash, user_id, expires_at)
     VALUES ($1, $2, now() + make_interval(secs => $3))`,
    [tokenHash, userId, ttlMs / 1000],
  );
}

/** Returns the session only if it is neither expired nor idle too long. */
export async function findActiveSession(
  pool: Pool,
  tokenHash: Buffer,
  idleMs: number,
): Promise<SessionRecord | null> {
  const { rows } = await pool.query<{
    id: string;
    last_seen_at: Date;
    user_id: string;
    email: string;
  }>(
    `SELECT s.id, s.last_seen_at, u.id AS user_id, u.email
       FROM sessions s
       JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1
        AND s.expires_at > now()
        AND s.last_seen_at > now() - make_interval(secs => $2)`,
    [tokenHash, idleMs / 1000],
  );
  const row = rows[0];
  return row
    ? { id: row.id, lastSeenAt: row.last_seen_at, user: { id: row.user_id, email: row.email } }
    : null;
}

export async function touchSession(pool: Pool, sessionId: string): Promise<void> {
  await pool.query('UPDATE sessions SET last_seen_at = now() WHERE id = $1', [sessionId]);
}

export async function deleteSessionByTokenHash(pool: Pool, tokenHash: Buffer): Promise<void> {
  await pool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
}

/** Removes expired and idle sessions. Returns how many were deleted. */
export async function deleteStaleSessions(pool: Pool, idleMs: number): Promise<number> {
  const { rowCount } = await pool.query(
    `DELETE FROM sessions
      WHERE expires_at <= now()
         OR last_seen_at <= now() - make_interval(secs => $1)`,
    [idleMs / 1000],
  );
  return rowCount ?? 0;
}
