import nodeSqlParser from 'node-sql-parser';

const { Parser } = nodeSqlParser;
const parser = new Parser();

/**
 * The independent security check between the AI and the company's SQL
 * endpoint. Generated SQL only runs if it is:
 *
 * - exactly one statement, parsed successfully in the source's dialect;
 * - a plain SELECT (CTEs and subqueries allowed): no INTO, no set
 *   operations, no data-changing statement anywhere;
 * - reading only registered, enabled tables and their visible columns;
 * - calling only functions from an allowlist (no sleep, file, network or
 *   admin functions);
 * - limited to the source's maximum row count.
 *
 * The query that runs is re-generated from the checked syntax tree, so
 * comments or tricks in the original text cannot slip through.
 */

export type SqlDialect = 'postgresql' | 'mysql' | 'mariadb' | 'sqlite' | 'transactsql';
export const SQL_DIALECTS: readonly SqlDialect[] = ['postgresql', 'mysql', 'mariadb', 'sqlite', 'transactsql'];

export type AllowedTable = {
  /** As registered, e.g. `public.orders`. */
  name: string;
  /** Lower-cased visible column names. */
  columns: ReadonlySet<string>;
  /** Lower-cased hidden column names (never readable). */
  hiddenColumns: ReadonlySet<string>;
};

export class SqlGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SqlGuardError';
  }
}

export const MAX_SQL_CHARS = 10_000;

/** Read-only functions generated SQL may call (lower-case). */
const ALLOWED_FUNCTIONS = new Set([
  // Aggregates
  'count', 'sum', 'avg', 'min', 'max', 'string_agg', 'group_concat', 'array_agg', 'stddev',
  'stddev_pop', 'stddev_samp', 'variance', 'var_pop', 'var_samp', 'median', 'bool_and', 'bool_or',
  'every', 'percentile_cont', 'percentile_disc', 'mode', 'count_big', 'listagg',
  // Window functions
  'row_number', 'rank', 'dense_rank', 'percent_rank', 'cume_dist', 'ntile', 'lag', 'lead',
  'first_value', 'last_value', 'nth_value',
  // Conditionals and nulls
  'coalesce', 'nullif', 'ifnull', 'isnull', 'nvl', 'iif', 'if', 'greatest', 'least', 'choose',
  // Strings
  'lower', 'upper', 'initcap', 'trim', 'ltrim', 'rtrim', 'btrim', 'length', 'char_length',
  'character_length', 'len', 'substring', 'substr', 'left', 'right', 'replace', 'concat',
  'concat_ws', 'position', 'strpos', 'instr', 'charindex', 'locate', 'lpad', 'rpad', 'reverse',
  'split_part', 'format', 'to_char', 'to_number', 'regexp_replace', 'regexp_like', 'like',
  // Numbers
  'round', 'floor', 'ceil', 'ceiling', 'abs', 'mod', 'power', 'pow', 'sqrt', 'exp', 'ln', 'log',
  'log10', 'sign', 'trunc', 'truncate', 'div',
  // Dates and times
  'now', 'current_date', 'current_timestamp', 'getdate', 'sysdatetime', 'date', 'time',
  'datetime', 'strftime', 'julianday', 'date_trunc', 'date_part', 'datepart', 'datename',
  'datediff', 'dateadd', 'date_add', 'date_sub', 'date_format', 'to_date', 'to_timestamp',
  'year', 'month', 'day', 'dayofweek', 'dayofmonth', 'dayofyear', 'week', 'weekday',
  'quarter', 'hour', 'minute', 'second', 'eomonth', 'last_day', 'age', 'make_date',
  'timestampdiff', 'timestampadd', 'unix_timestamp', 'from_unixtime', 'extract',
  // Types
  'cast', 'convert', 'try_cast', 'try_convert',
]);

/** Syntax tree node types that can read server state or variables. */
const FORBIDDEN_NODE_TYPES = new Set(['var', 'param']);

type Node = Record<string, unknown>;

function functionName(node: Node): string | undefined {
  const name = node.name;
  if (typeof name === 'string') return name;
  if (name && typeof name === 'object') {
    const parts = (name as { name?: unknown }).name;
    if (Array.isArray(parts)) {
      return parts
        .map((p) => (p && typeof p === 'object' ? String((p as { value?: unknown }).value ?? '') : String(p)))
        .join('.');
    }
  }
  return undefined;
}

type Walked = { functions: string[]; aliases: Set<string>; derived: Set<string>; problems: string[] };

/** Visits every node of the syntax tree, collecting what the checks need. */
function walk(value: unknown, out: Walked, depth = 0): void {
  if (depth > 200) {
    out.problems.push('The query is nested too deeply');
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) walk(item, out, depth + 1);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const node = value as Node;
  const type = node.type;
  if (typeof type === 'string') {
    if (type === 'function' || type === 'aggr_func' || type === 'window_func') {
      const name = functionName(node);
      if (name) out.functions.push(name);
    }
    if (FORBIDDEN_NODE_TYPES.has(type)) out.problems.push('Variables and parameters are not allowed');
    if (['insert', 'update', 'delete', 'replace', 'create', 'drop', 'alter', 'truncate', 'grant', 'call', 'exec', 'execute'].includes(type)) {
      out.problems.push(`${type.toUpperCase()} statements are not allowed`);
    }
    if (type === 'select') {
      const into = node.into as Node | null | undefined;
      if (into && (into.expr || into.type || (into.position !== null && into.position !== undefined))) {
        out.problems.push('SELECT ... INTO is not allowed');
      }
      // The parser chains set operations under `_next`.
      if (node['_next'] || node.set_op) out.problems.push('UNION, INTERSECT and EXCEPT are not allowed');
      if (node.for_update || node.locking_read) out.problems.push('Locking clauses are not allowed');
    }
  }
  if (typeof node.as === 'string') out.aliases.add(node.as.toLowerCase());
  else if (node.as && typeof node.as === 'object') {
    const v = (node.as as { value?: unknown }).value;
    if (typeof v === 'string') out.aliases.add(v.toLowerCase());
  }
  // Derived tables (FROM (SELECT ...) AS x) and CTE names.
  // Derived tables: FROM (SELECT ...) AS x.
  const expr = node.expr;
  if (typeof node.as === 'string' && expr && typeof expr === 'object' && 'ast' in expr) {
    out.derived.add(node.as.toLowerCase());
  }
  // CTE names: WITH x AS (...).
  if (node.name && typeof node.name === 'object' && node.stmt) {
    const v = (node.name as { value?: unknown }).value;
    if (typeof v === 'string') out.derived.add(v.toLowerCase());
  }
  for (const [key, child] of Object.entries(node)) {
    if (key === 'tableList' || key === 'columnList') continue;
    walk(child, out, depth + 1);
  }
}

function lastPart(name: string): string {
  return name.split('.').at(-1)!.toLowerCase();
}

function resolveTable(
  schema: string | null,
  table: string,
  allowed: readonly AllowedTable[],
): AllowedTable | 'ambiguous' | undefined {
  const t = table.toLowerCase();
  const candidates = allowed.filter((a) => lastPart(a.name) === t);
  if (schema && schema !== 'null') {
    const s = schema.toLowerCase();
    return candidates.find((a) => {
      const parts = a.name.toLowerCase().split('.');
      return parts.length >= 2 && parts.at(-2) === s;
    });
  }
  if (candidates.length > 1) return 'ambiguous';
  return candidates[0];
}

/** Sets or lowers the row limit on the outermost SELECT. */
function enforceLimit(ast: Node, dialect: SqlDialect, maxRows: number): void {
  if (dialect === 'transactsql') {
    if (ast.limit && Array.isArray((ast.limit as Node).value) && ((ast.limit as Node).value as unknown[]).length > 0) {
      throw new SqlGuardError('Use TOP instead of OFFSET/FETCH');
    }
    const top = ast.top as { value?: unknown; percent?: unknown } | null | undefined;
    const current = typeof top?.value === 'number' && !top.percent ? top.value : undefined;
    ast.top = { value: current === undefined ? maxRows : Math.min(current, maxRows), percent: null };
    return;
  }
  const limit = ast.limit as { seperator?: string; value?: { type: string; value: unknown }[] } | null;
  const values = limit?.value ?? [];
  if (values.length === 0) {
    ast.limit = { seperator: '', value: [{ type: 'number', value: maxRows }] };
    return;
  }
  // MySQL "LIMIT offset, count" keeps the count second.
  const countIndex = limit?.seperator === ',' ? 1 : 0;
  const count = values[countIndex];
  if (!count || count.type !== 'number' || typeof count.value !== 'number') {
    throw new SqlGuardError('LIMIT must be a number');
  }
  count.value = Math.min(count.value, maxRows);
  for (const v of values) {
    if (v.type !== 'number') throw new SqlGuardError('LIMIT and OFFSET must be numbers');
  }
}

export type GuardResult = { sql: string; tables: string[] };

/** Checks generated SQL and returns the safe, re-generated query to run. */
export function guardSql(
  sql: string,
  options: { dialect: SqlDialect; tables: readonly AllowedTable[]; maxRows: number },
): GuardResult {
  const text = sql.trim().replace(/;\s*$/, '');
  if (!text) throw new SqlGuardError('The query is empty');
  if (text.length > MAX_SQL_CHARS) throw new SqlGuardError('The query is too long');
  const opt = { database: options.dialect };

  let ast: unknown;
  let tableList: string[];
  let columnList: string[];
  try {
    ast = parser.astify(text, opt);
    ({ tableList, columnList } = parser.parse(text, opt));
  } catch {
    throw new SqlGuardError(`The query is not valid ${options.dialect} SQL that the checker understands`);
  }
  const statements = Array.isArray(ast) ? ast : [ast];
  if (statements.length !== 1) throw new SqlGuardError('Only one statement is allowed');
  const root = statements[0] as Node;
  if (root.type !== 'select') throw new SqlGuardError('Only SELECT queries are allowed');

  const walked: Walked = { functions: [], aliases: new Set(), derived: new Set(), problems: [] };
  walk(root, walked);
  if (walked.problems.length > 0) throw new SqlGuardError(walked.problems[0]!);

  for (const fn of walked.functions) {
    const name = fn.toLowerCase().split('.').at(-1)!;
    if (!ALLOWED_FUNCTIONS.has(name)) throw new SqlGuardError(`The function ${fn} is not allowed`);
  }

  // Tables: every one must be registered and enabled (or a CTE/derived name).
  const used = new Map<string, AllowedTable>();
  for (const entry of tableList) {
    const [action, schema, table] = entry.split('::');
    if (action?.toLowerCase() !== 'select') throw new SqlGuardError('Only reading data is allowed');
    if (!table) throw new SqlGuardError('The query references an unknown table');
    if ((schema === 'null' || !schema) && walked.derived.has(table.toLowerCase())) continue;
    const resolved = resolveTable(schema ?? null, table, options.tables);
    if (resolved === 'ambiguous') {
      throw new SqlGuardError(`The table ${table} exists in more than one schema; qualify it with its schema`);
    }
    if (!resolved) {
      throw new SqlGuardError(`The table ${schema && schema !== 'null' ? `${schema}.` : ''}${table} is not available`);
    }
    used.set(resolved.name, resolved);
  }
  const usedTables = [...used.values()];

  // Columns: visible columns of the tables in use, or aliases defined in the query.
  for (const entry of columnList) {
    const [, table, column] = entry.split('::');
    if (!column) continue;
    const col = column.toLowerCase();
    if (col === '(.*)') {
      const scope =
        table && table !== 'null'
          ? usedTables.filter((t) => lastPart(t.name) === table.toLowerCase())
          : usedTables;
      if (scope.some((t) => t.hiddenColumns.size > 0)) {
        throw new SqlGuardError('SELECT * is not allowed on tables with hidden columns; list the columns');
      }
      continue;
    }
    if (table && table !== 'null') {
      const t = table.toLowerCase();
      if (walked.derived.has(t)) continue;
      const owner = usedTables.find((u) => lastPart(u.name) === t);
      if (!owner) throw new SqlGuardError(`The table ${table} is not available`);
      if (!owner.columns.has(col)) throw new SqlGuardError(`The column ${table}.${column} is not available`);
      continue;
    }
    if (walked.aliases.has(col)) continue;
    if (usedTables.some((u) => u.hiddenColumns.has(col))) {
      throw new SqlGuardError(`The column ${column} is not available`);
    }
    if (!usedTables.some((u) => u.columns.has(col)) && walked.derived.size === 0) {
      throw new SqlGuardError(`The column ${column} is not available`);
    }
  }

  enforceLimit(root, options.dialect, options.maxRows);
  const safe = parser.sqlify(root as never, opt);
  return { sql: safe, tables: usedTables.map((t) => t.name) };
}

/** Quotes an identifier for the dialect (used for server-built probe queries). */
export function quoteIdent(name: string, dialect: SqlDialect): string {
  return name
    .split('.')
    .map((part) => {
      if (dialect === 'mysql' || dialect === 'mariadb') return `\`${part.replace(/`/g, '``')}\``;
      if (dialect === 'transactsql') return `[${part.replace(/]/g, ']]')}]`;
      return `"${part.replace(/"/g, '""')}"`;
    })
    .join('.');
}
