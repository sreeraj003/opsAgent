/**
 * Replays a data source's rated questions (thumbs up/down in the chat) and
 * reports which still get a good answer: a quick check after changing the
 * model, prompt or schema.
 *
 *   npm run regression -- --email you@example.com --source <data source id>
 *   docker compose exec backend node dist/cli/regression.js --email ... --source ...
 *
 * Thumbs up: the new query must return the same rows as the approved one.
 * Thumbs down: the new query must differ from the rejected one.
 * Saved queries and caches are not used, so every question is written anew.
 * Prints questions and verdicts only, never rows. Calls the AI and the
 * source's endpoint once or twice per question.
 */
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { pino } from 'pino';
import { z } from 'zod';
import { createAiClient } from '../ai/providers.js';
import { findUserByEmail } from '../auth/store.js';
import { loadConfig } from '../config.js';
import { createDataQuestionHandler } from '../dataSources/ask.js';
import { QueryExecutor } from '../dataSources/executor.js';
import { listFeedback } from '../dataSources/feedback.js';
import { allowedTables, connectionForRecord } from '../dataSources/service.js';
import { guardSql } from '../dataSources/sqlGuard.js';
import { getDataSource } from '../dataSources/store.js';
import { UUID_PATTERN } from '../dataSources/validation.js';
import { createPool } from '../db/pool.js';

const MAX_CASES = 200;

/** Order-insensitive fingerprint of a result. */
function rowsKey(rows: readonly Record<string, unknown>[]): string {
  const lines = rows.map((row) => JSON.stringify(Object.values(row))).sort();
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

const normalizeSql = (sql: string) => sql.replace(/\s+/g, ' ').trim().toLowerCase();

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { email: { type: 'string' }, source: { type: 'string' } } });
  const email = z.email().max(254).safeParse(values.email?.trim());
  if (!email.success) throw new Error('Pass a valid --email.');
  const sourceId = values.source?.trim().toLowerCase() ?? '';
  if (!UUID_PATTERN.test(sourceId)) throw new Error('Pass the data source id with --source.');

  const config = loadConfig({
    ...process.env,
    // Write every query anew: no saved, verified or cached ones.
    DATA_LEARN_EXAMPLES: 'false',
    DATA_SQL_CACHE_TTL_SECONDS: '0',
    DATA_ANSWER_CACHE_TTL_SECONDS: '0',
  });
  const ai = createAiClient(config.ai);
  if (!ai) throw new Error('No AI provider key is set.');
  const logger = pino({ level: 'silent' });
  const pool = createPool({ databaseUrl: config.databaseUrl, max: 2 }, logger);
  try {
    const user = await findUserByEmail(pool, email.data);
    const record = user ? await getDataSource(pool, user.id, sourceId) : null;
    if (!user || !record) throw new Error('No such data source for that user.');
    const cases = ((await listFeedback(pool, user.id, sourceId, MAX_CASES)) ?? []).filter((f) => f.sql);
    if (cases.length === 0) {
      console.log('No rated answers with a query yet. Use thumbs up/down under answers in the chat.');
      return;
    }

    const executor = new QueryExecutor(config.dataSources);
    const connection = connectionForRecord(record, config.dataSources);
    const ask = createDataQuestionHandler(pool, config.dataSources, executor, config.ai);
    const guard = (sql: string) =>
      guardSql(sql, { dialect: record.sqlDialect, tables: allowedTables(record.tables), maxRows: record.maxRows });
    const run = async (sql: string) => rowsKey((await executor.run(connection, sql, { signal: AbortSignal.timeout(60_000) })).result.rows);

    let failed = 0;
    for (const item of cases) {
      const label = item.question.replace(/\s+/g, ' ').slice(0, 80);
      let verdict: string;
      try {
        const answer = await ask(user.id, sourceId, { messages: [{ role: 'user', content: item.question }], mode: 'text' }, ai, AbortSignal.timeout(110_000));
        const sql = answer?.status === 'answered' ? answer.sql : null;
        if (item.rating === 'up') {
          if (!sql) verdict = `FAIL  no query (${answer?.status ?? 'missing'})`;
          else {
            const expected = await run(guard(item.sql!).sql);
            verdict = (await run(sql)) === expected ? 'PASS  same rows as the approved answer' : 'FAIL  different rows than the approved answer';
          }
        } else {
          verdict = sql && normalizeSql(sql) === normalizeSql(item.sql!) ? 'FAIL  same query as the rejected answer' : 'PASS  differs from the rejected answer';
        }
      } catch (err) {
        verdict = `FAIL  ${err instanceof Error ? err.message.slice(0, 120) : 'error'}`;
      }
      if (verdict.startsWith('FAIL')) failed++;
      console.log(`${item.rating === 'up' ? '+1' : '-1'}  ${verdict}  "${label}"`);
    }
    console.log(`\n${cases.length - failed} of ${cases.length} passed.`);
    if (failed > 0) process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : 'Regression run failed.');
  process.exitCode = 1;
});
