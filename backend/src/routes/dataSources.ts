import { randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { requireAuth } from '../auth/session.js';
import type { Config } from '../config.js';
import { extractRows, snapshotData } from '../dataSources/context.js';
import { encryptSecret, secretContext } from '../dataSources/crypto.js';
import { DataFetchError } from '../dataSources/fetcher.js';
import { fetchRecord, isInsecureAuth } from '../dataSources/service.js';
import {
  DuplicateNameError,
  createDataSource,
  deleteDataSource,
  getDataSource,
  listDataSources,
  updateDataSource,
} from '../dataSources/store.js';
import { EndpointUrlError, parseEndpointUrl } from '../dataSources/urlGuard.js';
import {
  LIMITS,
  UUID_PATTERN,
  createDataSourceSchema,
  updateDataSourceSchema,
  type DataSourceInput,
} from '../dataSources/validation.js';
import type { Pool } from '../db/pool.js';
import { asyncHandler } from '../middleware/asyncHandler.js';

const SAMPLE_ROWS = 3;
const SAMPLE_CHARS = 2_000;

class InputError extends Error {}

/**
 * Settings > Data sources: CRUD for the signed-in user's own GET endpoints,
 * plus a connection test. Every query is scoped to req.user.id, so one user
 * can never read, change or fetch another user's source.
 */
export function dataSourcesRouter(pool: Pool, config: Config): Router {
  const router = Router();
  const settings = config.dataSources;

  router.use(requireAuth);
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  /** Unknown or malformed ids get the same 404 as another user's id. */
  function sourceId(req: Request, res: Response): string | undefined {
    const id = req.params.id;
    if (typeof id === 'string' && UUID_PATTERN.test(id)) return id.toLowerCase();
    res.status(404).json({ error: 'Data source not found' });
    return undefined;
  }

  /** Validates the URL and auth header rules shared by create and update. */
  function checkInput(input: DataSourceInput, keepsStoredAuth: boolean): string {
    let url: URL;
    try {
      url = parseEndpointUrl(input.endpointUrl, { allowPrivateHosts: settings.allowPrivateHosts });
    } catch (err) {
      throw new InputError(err instanceof EndpointUrlError ? err.message : 'Invalid endpoint URL');
    }
    const endpointUrl = url.toString();
    if (input.authHeader && !settings.encryptionKey) {
      throw new InputError(
        'Auth headers are turned off: the server needs DATA_SOURCE_ENCRYPTION_KEY to store them',
      );
    }
    if ((input.authHeader || keepsStoredAuth) && isInsecureAuth(endpointUrl, settings)) {
      throw new InputError('Auth headers are only sent to https:// endpoints');
    }
    return endpointUrl;
  }

  function encryptHeader(userId: string, id: string, header: { name: string; value: string }) {
    return {
      name: header.name,
      value: encryptSecret(settings.encryptionKey!, header.value, secretContext(userId, id)),
    };
  }

  function sendInputError(res: Response, err: unknown): boolean {
    if (err instanceof InputError) {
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
        authHeadersEnabled: settings.encryptionKey !== undefined,
        limits: {
          maxSources: LIMITS.maxSourcesPerUser,
          nameChars: LIMITS.nameChars,
          descriptionChars: LIMITS.descriptionChars,
          schemaChars: LIMITS.schemaChars,
          urlChars: LIMITS.urlChars,
          headerValueChars: LIMITS.headerValueChars,
        },
      });
    }),
  );

  router.post(
    '/',
    asyncHandler(async (req, res) => {
      const parsed = createDataSourceSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid request' });
        return;
      }
      const userId = req.user!.id;
      const id = randomUUID();
      try {
        const endpointUrl = checkInput(parsed.data, false);
        const { authHeader, ...rest } = parsed.data;
        const created = await createDataSource(
          pool,
          userId,
          id,
          { ...rest, endpointUrl },
          authHeader ? encryptHeader(userId, id, authHeader) : null,
          LIMITS.maxSourcesPerUser,
        );
        if (!created) {
          res
            .status(409)
            .json({ error: `You can have at most ${LIMITS.maxSourcesPerUser} data sources` });
          return;
        }
        req.log.info({ dataSourceId: id }, 'Data source created');
        res.status(201).json({ dataSource: created });
      } catch (err) {
        if (!sendInputError(res, err)) throw err;
      }
    }),
  );

  router.put(
    '/:id',
    asyncHandler(async (req, res) => {
      const id = sourceId(req, res);
      if (!id) return;
      const parsed = updateDataSourceSchema.safeParse(req.body);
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
      const { authHeader, ...rest } = parsed.data;
      const keepsStoredAuth = authHeader === undefined && existing.authHeaderName !== null;
      try {
        const endpointUrl = checkInput(parsed.data, keepsStoredAuth);
        // A stored secret must never follow the URL to a new host without
        // the user typing it again.
        if (keepsStoredAuth && new URL(endpointUrl).origin !== new URL(existing.endpointUrl).origin) {
          throw new InputError('Re-enter the auth header value when you change the endpoint host');
        }
        const updated = await updateDataSource(
          pool,
          userId,
          id,
          { ...rest, endpointUrl },
          authHeader === undefined
            ? undefined
            : authHeader === null
              ? null
              : encryptHeader(userId, id, authHeader),
        );
        if (!updated) {
          res.status(404).json({ error: 'Data source not found' });
          return;
        }
        req.log.info({ dataSourceId: id }, 'Data source updated');
        res.json({ dataSource: updated });
      } catch (err) {
        if (!sendInputError(res, err)) throw err;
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
      req.log.info({ dataSourceId: id }, 'Data source deleted');
      res.status(204).end();
    }),
  );

  // Each test makes an outbound request, so it is limited per user.
  const testLimiter = rateLimit({
    windowMs: settings.testRateLimit.windowMs,
    limit: settings.testRateLimit.max,
    keyGenerator: (req) => `user:${req.user!.id}`,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Too many connection tests. Wait a moment and try again.' },
  });

  /** Calls the endpoint once and reports what the assistant would see. */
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
      const started = Date.now();
      try {
        const result = await fetchRecord(record, settings);
        const snapshot = snapshotData(result.data, settings.maxPromptChars);
        const rows = extractRows(result.data);
        const sampleSource = rows ? rows.slice(0, SAMPLE_ROWS) : result.data;
        const sampleText = JSON.stringify(sampleSource, null, 2) ?? 'null';
        req.log.info(
          { dataSourceId: id, status: result.status, bytes: result.bytes, latencyMs: Date.now() - started },
          'Data source test succeeded',
        );
        res.json({
          ok: true,
          status: result.status,
          bytes: result.bytes,
          latencyMs: Date.now() - started,
          totalRows: snapshot.totalRows ?? null,
          includedRows: snapshot.includedRows ?? null,
          truncatedForAi: snapshot.truncated,
          sample:
            sampleText.length > SAMPLE_CHARS ? `${sampleText.slice(0, SAMPLE_CHARS)}…` : sampleText,
        });
      } catch (err) {
        if (err instanceof DataFetchError) {
          req.log.warn(
            { dataSourceId: id, fetchErrorKind: err.kind, upstreamStatus: err.upstreamStatus },
            'Data source test failed',
          );
          res.status(502).json({ error: err.message });
          return;
        }
        throw err;
      }
    }),
  );

  return router;
}
