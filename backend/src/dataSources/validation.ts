import { z } from 'zod';
import { SQL_DIALECTS } from './sqlGuard.js';

// oxlint-disable-next-line no-control-regex -- matching them is the point.
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
// oxlint-disable-next-line no-control-regex -- matching them is the point.
const ANY_CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Headers the server sets itself or that would change how the request is made. */
const RESERVED_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'connection',
  'content-length',
  'host',
  'keep-alive',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'user-agent',
]);

export const LIMITS = {
  maxSourcesPerUser: 20,
  nameChars: 80,
  descriptionChars: 500,
  urlChars: 2_048,
  headerValueChars: 4_096,
  maxExtraHeaders: 10,
  maxSecretQuery: 10,
  maxTables: 500,
  maxColumns: 500,
  schemaImportChars: 2_000_000,
} as const;

const headerName = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/, 'Header names may use letters, digits and - _ .')
  .refine(
    (name) => !RESERVED_HEADERS.has(name.toLowerCase()) && !name.toLowerCase().startsWith('proxy-'),
    'That header is set by the server and cannot be used',
  );

const secretValue = (label: string) =>
  z
    .string()
    .trim()
    .min(1, `${label} value is empty`)
    .max(LIMITS.headerValueChars, `${label} value is too long`)
    .refine((value) => !ANY_CONTROL_CHARS.test(value), `${label} value has invalid characters`);

const authHeaderSchema = z
  .object({ name: headerName, value: secretValue('Auth header') })
  .strict();

const queryName = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_.\-[\]]{1,64}$/, 'Parameter names may use letters, digits and _ . - [ ]');

/** On update, a missing value keeps the stored one for that name. */
const extraHeaderSchema = z.object({ name: headerName, value: secretValue('Header').optional() }).strict();
const queryParamSchema = z
  .object({ name: queryName, value: secretValue('Parameter').optional() })
  .strict();

function unique(names: string[], caseInsensitive: boolean): boolean {
  const keys = names.map((n) => (caseInsensitive ? n.toLowerCase() : n));
  return new Set(keys).size === keys.length;
}

const fields = {
  name: z
    .string()
    .trim()
    .min(1, 'Name is required')
    .max(LIMITS.nameChars, `Name must be at most ${LIMITS.nameChars} characters`)
    .refine((value) => !ANY_CONTROL_CHARS.test(value), 'Name has invalid characters'),
  description: z
    .string()
    .trim()
    .max(LIMITS.descriptionChars, `Description must be at most ${LIMITS.descriptionChars} characters`)
    .refine((value) => !CONTROL_CHARS.test(value), 'Description has invalid characters')
    .default(''),
  endpointUrl: z
    .string()
    .trim()
    .min(1, 'Endpoint URL is required')
    .max(LIMITS.urlChars, 'Endpoint URL is too long'),
};

const plainText = (label: string, max: number) =>
  z
    .string()
    .trim()
    .max(max, `${label} must be at most ${max} characters`)
    .refine((value) => !CONTROL_CHARS.test(value), `${label} has invalid characters`);

const identifier = (label: string, max: number) =>
  z
    .string()
    .trim()
    .min(1, `${label} is empty`)
    .max(max, `${label} is too long`)
    .refine((value) => !ANY_CONTROL_CHARS.test(value), `${label} has invalid characters`);

const columnSchema = z
  .object({
    name: identifier('Column name', 128),
    type: plainText('Column type', 100).default(''),
    comment: plainText('Column comment', 500).default(''),
    // Hidden columns can never be read by generated SQL.
    hidden: z.boolean().default(false),
  })
  .strict();

const tableSchema = z
  .object({
    name: identifier('Table name', 200),
    description: plainText('Table description', 1000).default(''),
    enabled: z.boolean().default(true),
    columns: z
      .array(columnSchema)
      .min(1, 'A table needs at least one column')
      .max(LIMITS.maxColumns, `A table can have at most ${LIMITS.maxColumns} columns`)
      .refine((cols) => unique(cols.map((c) => c.name), true), 'Column names must be unique'),
    foreignKeys: z
      .array(
        z
          .object({
            columns: z.array(identifier('Column name', 128)).min(1).max(16),
            refTable: identifier('Table name', 200),
            refColumns: z.array(identifier('Column name', 128)).max(16).default([]),
          })
          .strict(),
      )
      .max(50)
      .default([]),
  })
  .strict();

/** Everything that decides how the endpoint is called. */
const connectionFields = {
  endpointUrl: fields.endpointUrl,
  sqlParam: queryName.default('sql'),
  sqlDialect: z.enum(SQL_DIALECTS as [string, ...string[]]).default('postgresql'),
  maxRows: z.number().int().min(1).max(5_000).default(200),
  authHeader: authHeaderSchema.nullable().optional(),
  extraHeaders: z
    .array(extraHeaderSchema)
    .max(LIMITS.maxExtraHeaders, `At most ${LIMITS.maxExtraHeaders} extra headers`)
    .refine((list) => unique(list.map((h) => h.name), true), 'Header names must be unique')
    .optional(),
  secretQuery: z
    .array(queryParamSchema)
    .max(LIMITS.maxSecretQuery, `At most ${LIMITS.maxSecretQuery} secret parameters`)
    .refine((list) => unique(list.map((q) => q.name), false), 'Parameter names must be unique')
    .optional(),
  timeoutMs: z.number().int().min(1_000).max(30_000).nullable().default(null),
  cacheTtlSeconds: z.number().int().min(0).max(3_600).default(60),
  maxRequestsPerMinute: z.number().int().min(1).max(600).default(30),
};

type ConnectionShape = {
  sqlParam: string;
  authHeader?: { name: string } | null | undefined;
  extraHeaders?: { name: string }[] | undefined;
  secretQuery?: { name: string }[] | undefined;
};

function consistent(body: ConnectionShape, ctx: z.RefinementCtx): void {
  const auth = body.authHeader?.name.toLowerCase();
  if (auth && body.extraHeaders?.some((h) => h.name.toLowerCase() === auth)) {
    ctx.addIssue({ code: 'custom', message: 'An extra header has the same name as the auth header', path: ['extraHeaders'] });
  }
  if (body.secretQuery?.some((q) => q.name === body.sqlParam)) {
    ctx.addIssue({ code: 'custom', message: 'A secret parameter has the same name as the SQL parameter', path: ['secretQuery'] });
  }
}

/**
 * POST /api/data-sources and PUT /api/data-sources/:id. On update, an
 * omitted `authHeader`, `extraHeaders` or `secretQuery` keeps what is
 * stored, an item without `value` keeps that item's stored value, and
 * `authHeader: null` removes the auth header.
 */
export const dataSourceSchema = z
  .object({
    name: fields.name,
    description: fields.description,
    ...connectionFields,
    tables: z
      .array(tableSchema)
      .max(LIMITS.maxTables, `At most ${LIMITS.maxTables} tables`)
      .refine((list) => unique(list.map((t) => t.name), true), 'Table names must be unique')
      .default([]),
  })
  .strict()
  .superRefine(consistent);

/** POST /api/data-sources/test: try a connection before (re)saving it. */
export const testConfigSchema = z
  .object({
    // Reuse this source's stored secrets for values left blank.
    id: z.string().regex(/^[0-9a-f-]{36}$/i).optional(),
    ...connectionFields,
    // Optional table to read a few rows from; otherwise SELECT 1.
    probeTable: tableSchema.optional(),
  })
  .strict()
  .superRefine(consistent);

/** POST /api/data-sources/parse-schema. */
export const parseSchemaRequest = z
  .object({
    text: z.string().min(1, 'The schema is empty').max(LIMITS.schemaImportChars, 'The schema file is too large'),
    fileName: z.string().max(255).default(''),
  })
  .strict();

export type DataSourceInput = z.infer<typeof dataSourceSchema>;
export type ConnectionInput = z.infer<typeof testConfigSchema>;
export type TableInput = z.infer<typeof tableSchema>;

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
