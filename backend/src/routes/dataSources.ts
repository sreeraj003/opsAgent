import { randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { requireAuth } from '../auth/session.js';
import type { Config } from '../config.js';
import type { QueryExecutor } from '../dataSources/executor.js';
import { DataFetchError } from '../dataSources/fetcher.js';
import { deleteExample, listExamples, setExampleVerified } from '../dataSources/examples.js';
import { listFeedback } from '../dataSources/feedback.js';
import { SchemaParseError, parseSchemaText } from '../dataSources/schemaParser.js';
import {
  InputError,
  buildConnection,
  connectionForRecord,
  normalizeEndpoint,
  resolveSecrets,
  toStoredFields,
} from '../dataSources/service.js';
import { SQL_DIALECTS, SqlGuardError, guardSql, quoteIdent, type SqlDialect } from '../dataSources/sqlGuard.js';
import {
  DuplicateNameError,
  createDataSource,
  deleteDataSource,
  getDataSource,
  listDataSources,
  recordTestResult,
  updateDataSource,
  type StoredTable,
} from '../dataSources/store.js';
import {
  LIMITS,
  UUID_PATTERN,
  dataSourceSchema,
  parseSchemaRequest,
  testConfigSchema,
} from '../dataSources/validation.js';
import type { Pool } from '../db/pool.js';
import { asyncHandler } from '../middleware/asyncHandler.js';

const PROBE_ROWS = 5;
const PROBE_COLUMNS = 8;

/** The read-only query a connection test sends: a few rows of one table, or SELECT 1. */
function probeQuery(table: Pick<StoredTable, 'name' | 'columns'> | undefined, dialect: SqlDialect) {
  if (!table) return { sql: 'SELECT 1 AS ok', allowed: [] };
  const visible = table.columns.filter((c) => !('hidden' in c) || !c.hidden).slice(0, PROBE_COLUMNS);
  const sql = `SELECT ${visible.map((c) => quoteIdent(c.name, dialect)).join(', ')} FROM ${quoteIdent(table.name, dialect)}`;
  return {
    sql,
    allowed: [{ name: table.name, columns: new Set(visible.map((c) => c.name.toLowerCase())), hiddenColumns: new Set<string>() }],
  };
}

/**
 * Settings > Data sources: the signed-in user's connections to SQL-over-GET
 * endpoints, their registered tables, schema import and connection tests.
 * Every query is scoped to req.user.id.
 */
export function dataSourcesRouter(pool: Pool, config: Config, executor: QueryExecutor): Router {
  const router = Router();
  const settings = config.dataSources;

  router.use(requireAuth);
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  function sourceId(req: Request, res: Response): string | undefined {
    const id = req.params.id;
    if (typeof id === 'string' && UUID_PATTERN.test(id)) return id.toLowerCase();
    res.status(404).json({ error: 'Data source not found' });
    return undefined;
  }

  function sendKnownError(res: Response, err: unknown): boolean {
    if (err instanceof InputError || err instanceof SchemaParseError || err instanceof SqlGuardError) {
      res.status(400).json({ error: err.message });
      return true;
    }
    if (err instanceof DuplicateNameError) {
      res.status(409).json({ error: err.message });
      return true;
    }
    return false;
  }

  router.get(
    '/',
    asyncHandler(async (req, res) => {
      res.json({
        dataSources: await listDataSources(pool, req.user!.id),
        secretsEnabled: settings.encryptionKey !== undefined,
        privateHostsAllowed: settings.allowPrivateHosts,
        dialects: SQL_DIALECTS,
        defaults: { timeoutMs: settings.timeoutMs, maxRows: 200, cacheTtlSeconds: 60, maxRequestsPerMinute: 30 },
        limits: {
          maxSources: LIMITS.maxSourcesPerUser,
          nameChars: LIMITS.nameChars,
          descriptionChars: LIMITS.descriptionChars,
          urlChars: LIMITS.urlChars,
          headerValueChars: LIMITS.headerValueChars,
          maxExtraHeaders: LIMITS.maxExtraHeaders,
          maxSecretQuery: LIMITS.maxSecretQuery,
          maxTables: LIMITS.maxTables,
          schemaImportBytes: LIMITS.schemaImportChars,
        },
      });
    }),
  );

  /** Full detail for the edit form (tables included, secret values never). */
  router.get(
    '/:id',
    asyncHandler(async (req, res) => {
      const id = sourceId(req, res);
      if (!id) return;
      const record = await getDataSource(pool, req.user!.id, id);
      if (!record) {
        res.status(404).json({ error: 'Data source not found' });
        return;
      }
      const { authHeaderValue: _a, secrets: _s, userId: _u, ...detail } = record;
      res.json({ dataSource: detail });
    }),
  );

  /** Reads tables out of an exported schema. Nothing is saved or executed. */
  router.post(
    '/parse-schema',
    asyncHandler(async (req, res) => {
      const parsed = parseSchemaRequest.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' });
        return;
      }
      try {
        const tables = parseSchemaText(parsed.data.text, parsed.data.fileName);
        res.json({ tables });
      } catch (err) {
        if (!sendKnownError(res, err)) throw err;
      }
    }),
  );

  router.post(
    '/',
    asyncHandler(async (req, res) => {
      const parsed = dataSourceSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' });
        return;
      }
      const userId = req.user!.id;
      const id = randomUUID();
      try {
        const endpointUrl = normalizeEndpoint(parsed.data.endpointUrl, settings);
        const secrets = resolveSecrets(parsed.data, endpointUrl, null, settings);
        const created = await createDataSource(
          pool,
          userId,
          id,
          toStoredFields(parsed.data, endpointUrl, secrets, userId, id, settings),
          LIMITS.maxSourcesPerUser,
        );
        if (!created) {
          res.status(409).json({ error: `You can have at most ${LIMITS.maxSourcesPerUser} data sources` });
          return;
        }
        req.log.info({ dataSourceId: id, tables: parsed.data.tables.length }, 'Data source created');
        res.status(201).json({ dataSource: created });
      } catch (err) {
        if (!sendKnownError(res, err)) throw err;
      }
    }),
  );

  router.put(
    '/:id',
    asyncHandler(async (req, res) => {
      const id = sourceId(req, res);
      if (!id) return;
      const parsed = dataSourceSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' });
        return;
      }
      const userId = req.user!.id;
      const existing = await getDataSource(pool, userId, id);
      if (!existing) {
        res.status(404).json({ error: 'Data source not found' });
        return;
      }
      try {
        const endpointUrl = normalizeEndpoint(parsed.data.endpointUrl, settings);
        const secrets = resolveSecrets(parsed.data, endpointUrl, existing, settings);
        const updated = await updateDataSource(
          pool,
          userId,
          id,
          toStoredFields(parsed.data, endpointUrl, secrets, userId, id, settings),
        );
        if (!updated) {
          res.status(404).json({ error: 'Data source not found' });
          return;
        }
        executor.invalidate(id);
        req.log.info({ dataSourceId: id, tables: parsed.data.tables.length }, 'Data source updated');
        res.json({ dataSource: updated });
      } catch (err) {
        if (!sendKnownError(res, err)) throw err;
      }
    }),
  );

  router.delete(
    '/:id',
    asyncHandler(async (req, res) => {
      const id = sourceId(req, res);
      if (!id) return;
      if (!(await deleteDataSource(pool, req.user!.id, id))) {
        res.status(404).json({ error: 'Data source not found' });
        return;
      }
      executor.invalidate(id);
      req.log.info({ dataSourceId: id }, 'Data source deleted');
      res.status(204).end();
    }),
  );

  /** Questions this source answered, with their SQL; verified ones are reused as they are. */
  router.get(
    '/:id/examples',
    asyncHandler(async (req, res) => {
      const id = sourceId(req, res);
      if (!id) return;
      const examples = await listExamples(pool, req.user!.id, id);
      if (!examples) {
        res.status(404).json({ error: 'Data source not found' });
        return;
      }
      res.json({ examples });
    }),
  );

  /** The source's regression set: rated answers, newest first. */
  router.get(
    '/:id/feedback',
    asyncHandler(async (req, res) => {
      const id = sourceId(req, res);
      if (!id) return;
      const feedback = await listFeedback(pool, req.user!.id, id);
      if (!feedback) {
        res.status(404).json({ error: 'Data source not found' });
        return;
      }
      res.json({ feedback });
    }),
  );

  function exampleId(req: Request, res: Response): string | undefined {
    const id = req.params.exampleId;
    if (typeof id === 'string' && UUID_PATTERN.test(id)) return id.toLowerCase();
    res.status(404).json({ error: 'Saved question not found' });
    return undefined;
  }

  router.patch(
    '/:id/examples/:exampleId',
    asyncHandler(async (req, res) => {
      const id = sourceId(req, res);
      if (!id) return;
      const example = exampleId(req, res);
      if (!example) return;
      const verified = (req.body as { verified?: unknown } | undefined)?.verified;
      if (typeof verified !== 'boolean' || Object.keys(req.body as object).length !== 1) {
        res.status(400).json({ error: 'Send {"verified": true} or {"verified": false}' });
        return;
      }
      const updated = await setExampleVerified(pool, req.user!.id, id, example, verified);
      if (!updated) {
        res.status(404).json({ error: 'Saved question not found' });
        return;
      }
      req.log.info({ dataSourceId: id, exampleId: example, verified }, 'Saved question updated');
      res.json({ example: updated });
    }),
  );

  router.delete(
    '/:id/examples/:exampleId',
    asyncHandler(async (req, res) => {
      const id = sourceId(req, res);
      if (!id) return;
      const example = exampleId(req, res);
      if (!example) return;
      if (!(await deleteExample(pool, req.user!.id, id, example))) {
        res.status(404).json({ error: 'Saved question not found' });
        return;
      }
      req.log.info({ dataSourceId: id, exampleId: example }, 'Saved question deleted');
      res.status(204).end();
    }),
  );

  // Each test calls the external server, so it is limited per user.
  const testLimiter = rateLimit({
    windowMs: settings.testRateLimit.windowMs,
    limit: settings.testRateLimit.max,
    keyGenerator: (req) => `user:${req.user!.id}`,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Too many connection tests. Wait a moment and try again.' },
  });

  async function runProbe(
    req: Request,
    res: Response,
    connection: Parameters<QueryExecutor['run']>[0],
    dialect: SqlDialect,
    table: Pick<StoredTable, 'name' | 'columns'> | undefined,
  ): Promise<{ ok: boolean; message: string } | undefined> {
    const probe = probeQuery(table, dialect);
    const { sql } = guardSql(probe.sql, { dialect, tables: probe.allowed, maxRows: PROBE_ROWS });
    const started = Date.now();
    try {
      const { result, stats } = await executor.run(connection, sql, { useCache: false });
      const latencyMs = Date.now() - started;
      req.log.info(
        { dataSourceKey: connection.key, status: result.status, bytes: result.bytes, attempts: stats.attempts, latencyMs },
        'Data source test succeeded',
      );
      const message = `HTTP ${result.status}, ${result.totalRows} row(s) in ${latencyMs} ms`;
      res.json({
        ok: true,
        sql,
        status: result.status,
        latencyMs,
        attempts: stats.attempts,
        bytes: result.bytes,
        rowCount: result.totalRows,
        columns: result.columns,
        rows: result.rows.slice(0, PROBE_ROWS),
        message,
      });
      return { ok: true, message };
    } catch (err) {
      if (err instanceof DataFetchError) {
        req.log.warn(
          { dataSourceKey: connection.key, fetchErrorKind: err.kind, upstreamStatus: err.upstreamStatus },
          'Data source test failed',
        );
        res.status(502).json({ error: err.message, kind: err.kind, sql });
        return { ok: false, message: err.message };
      }
      throw err;
    }
  }

  /** Tests a connection from the form, before saving. Blank secrets reuse the stored ones. */
  router.post(
    '/test',
    testLimiter,
    asyncHandler(async (req, res) => {
      const parsed = testConfigSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' });
        return;
      }
      const userId = req.user!.id;
      const existing = parsed.data.id ? await getDataSource(pool, userId, parsed.data.id.toLowerCase()) : null;
      if (parsed.data.id && !existing) {
        res.status(404).json({ error: 'Data source not found' });
        return;
      }
      try {
        const endpointUrl = normalizeEndpoint(parsed.data.endpointUrl, settings);
        const secrets = resolveSecrets(parsed.data, endpointUrl, existing, settings);
        const connection = buildConnection(
          {
            ...parsed.data,
            endpointUrl,
            // Shares the source's outbound budget when it exists.
            key: existing?.id ?? `test:${userId}`,
            version: 'test',
            cacheTtlSeconds: 0,
          },
          secrets,
          settings,
        );
        await runProbe(req, res, connection, parsed.data.sqlDialect as SqlDialect, parsed.data.probeTable);
      } catch (err) {
        if (!sendKnownError(res, err)) throw err;
      }
    }),
  );

  /** Tests a saved source and records the result for the list. */
  router.post(
    '/:id/test',
    testLimiter,
    asyncHandler(async (req, res) => {
      const id = sourceId(req, res);
      if (!id) return;
      const record = await getDataSource(pool, req.user!.id, id);
      if (!record) {
        res.status(404).json({ error: 'Data source not found' });
        return;
      }
      let outcome: { ok: boolean; message: string } | undefined;
      try {
        const connection = connectionForRecord(record, settings);
        outcome = await runProbe(req, res, connection, record.sqlDialect, record.tables.find((t) => t.enabled));
      } catch (err) {
        if (err instanceof DataFetchError) {
          res.status(502).json({ error: err.message, kind: err.kind });
          outcome = { ok: false, message: err.message };
        } else if (!sendKnownError(res, err)) {
          throw err;
        }
      }
      if (outcome) await recordTestResult(pool, req.user!.id, id, outcome.ok, outcome.message);
    }),
  );

  return router;
}
