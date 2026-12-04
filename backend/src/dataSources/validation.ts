import { z } from 'zod';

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
  schemaChars: 20_000,
  urlChars: 2_048,
  headerValueChars: 4_096,
} as const;

const authHeaderSchema = z
  .object({
    name: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/, 'Auth header name is not a valid header name')
      .refine(
        (name) => !RESERVED_HEADERS.has(name.toLowerCase()) && !name.toLowerCase().startsWith('proxy-'),
        'That header is set by the server and cannot be used',
      ),
    value: z
      .string()
      .trim()
      .min(1, 'Auth header value is empty')
      .max(LIMITS.headerValueChars, 'Auth header value is too long')
      .refine((value) => !ANY_CONTROL_CHARS.test(value), 'Auth header value has invalid characters'),
  })
  .strict();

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
  tableSchema: z
    .string()
    .trim()
    .min(1, 'Table schema is required')
    .max(LIMITS.schemaChars, `Table schema must be at most ${LIMITS.schemaChars} characters`)
    .refine((value) => !CONTROL_CHARS.test(value), 'Table schema has invalid characters'),
  endpointUrl: z
    .string()
    .trim()
    .min(1, 'Endpoint URL is required')
    .max(LIMITS.urlChars, 'Endpoint URL is too long'),
};

/** POST /api/data-sources. */
export const createDataSourceSchema = z
  .object({ ...fields, authHeader: authHeaderSchema.nullable().optional() })
  .strict();

/**
 * PUT /api/data-sources/:id. `authHeader` omitted keeps the stored header,
 * null removes it, and an object replaces it.
 */
export const updateDataSourceSchema = createDataSourceSchema;

export type DataSourceInput = z.infer<typeof createDataSourceSchema>;

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
