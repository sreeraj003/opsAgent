/**
 * Reads table definitions out of an exported database schema. The SQL is
 * only scanned as text to find CREATE TABLE statements (plus COMMENT ON and
 * foreign keys); nothing is executed.
 *
 * Supported: pg_dump / mysqldump / SQLite .schema / SQL Server scripts and
 * hand-written DDL, and JSON exports (information_schema.columns rows,
 * `{ tables: [{ name, columns }] }`, or `{ "<table>": { "<column>": "<type>" } }`).
 */

export type ParsedColumn = { name: string; type: string; comment: string };
export type ForeignKey = { columns: string[]; refTable: string; refColumns: string[] };
export type ParsedTable = {
  name: string;
  description: string;
  columns: ParsedColumn[];
  foreignKeys: ForeignKey[];
};

export const PARSE_LIMITS = { maxTables: 500, maxColumns: 500 } as const;

export class SchemaParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SchemaParseError';
  }
}

function isLineStart(text: string, index: number): boolean {
  return text.slice(text.lastIndexOf('\n', index - 1) + 1, index).trim() === '';
}

function isLineEnd(text: string, index: number): boolean {
  const end = text.indexOf('\n', index);
  return text.slice(index, end === -1 ? text.length : end).trim() === '';
}

function skipQuoted(text: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === '\\' && quote === "'") {
      i += 2;
      continue;
    }
    if (text[i] === quote) {
      if (text[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  return text.length;
}

/** Splits SQL into top-level statements, respecting strings, comments and dollar quotes. */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      const end = sql.indexOf('\n', i);
      i = end === -1 ? n : end + 1;
    } else if (ch === '#' && isLineStart(sql, i)) {
      const end = sql.indexOf('\n', i);
      i = end === -1 ? n : end + 1;
    } else if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
    } else if (ch === "'" || ch === '"' || ch === '`') {
      i = skipQuoted(sql, i, ch);
    } else if (ch === '[' && /^\[[^\]\n]*\]/.test(sql.slice(i, i + 130))) {
      i = sql.indexOf(']', i) + 1;
    } else if (ch === '$') {
      const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(i, i + 64));
      if (tag) {
        const end = sql.indexOf(tag[0], i + tag[0].length);
        i = end === -1 ? n : end + tag[0].length;
      } else {
        i++;
      }
    } else if (ch === ';') {
      statements.push(sql.slice(start, i));
      start = ++i;
    } else if (
      (ch === 'G' || ch === 'g') &&
      /^GO\b/i.test(sql.slice(i, i + 3)) &&
      isLineStart(sql, i) &&
      isLineEnd(sql, i + 2)
    ) {
      statements.push(sql.slice(start, i));
      i += 2;
      start = i;
    } else {
      i++;
    }
  }
  if (start < n) statements.push(sql.slice(start));
  return statements.map((s) => s.trim()).filter((s) => s.length > 0);
}

function stripLeadingComments(statement: string): string {
  let s = statement;
  for (;;) {
    const trimmed = s.trimStart();
    if (trimmed.startsWith('--') || trimmed.startsWith('#')) {
      const end = trimmed.indexOf('\n');
      s = end === -1 ? '' : trimmed.slice(end + 1);
    } else if (trimmed.startsWith('/*')) {
      const end = trimmed.indexOf('*/');
      s = end === -1 ? '' : trimmed.slice(end + 2);
    } else {
      return trimmed;
    }
  }
}

const IDENT = String.raw`(?:"(?:[^"]|"")+"|\x60[^\x60]+\x60|\[[^\]]+\]|[A-Za-z_][\w$#@]*)`;
const QUALIFIED = String.raw`${IDENT}(?:\s*\.\s*${IDENT}){0,2}`;
const CREATE_TABLE = new RegExp(
  String.raw`^CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL|LOCAL)\s+)?(?:(?:TEMP|TEMPORARY|UNLOGGED)\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(${QUALIFIED})\s*\(`,
  'i',
);
const COMMENT_ON = new RegExp(
  String.raw`^COMMENT\s+ON\s+(TABLE|COLUMN)\s+(${QUALIFIED})\s+IS\s+'((?:[^']|'')*)'`,
  'i',
);
const ALTER_FK = new RegExp(
  String.raw`^ALTER\s+TABLE\s+(?:ONLY\s+)?(?:IF\s+EXISTS\s+)?(${QUALIFIED})\s+ADD\s+(?:CONSTRAINT\s+${IDENT}\s+)?FOREIGN\s+KEY\s*\(([^)]*)\)\s*REFERENCES\s+(${QUALIFIED})\s*\(([^)]*)\)`,
  'i',
);
const TABLE_FK = new RegExp(
  String.raw`^(?:CONSTRAINT\s+${IDENT}\s+)?FOREIGN\s+KEY\s*\(([^)]*)\)\s*REFERENCES\s+(${QUALIFIED})\s*(?:\(([^)]*)\))?`,
  'i',
);
const INLINE_REF = new RegExp(String.raw`\bREFERENCES\s+(${QUALIFIED})\s*(?:\(([^)]*)\))?`, 'i');
const CONSTRAINT_START =
  /^(CONSTRAINT|PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|KEY|INDEX|FULLTEXT|SPATIAL|EXCLUDE|LIKE|PERIOD)\b/i;
// Where a column's type ends and its constraints begin.
const TYPE_END =
  /\s+(?:NOT\s+NULL|NULL|DEFAULT|PRIMARY|REFERENCES|CHECK|UNIQUE|COMMENT|CONSTRAINT|COLLATE|GENERATED|AUTO_INCREMENT|AUTOINCREMENT|IDENTITY|ON\s+UPDATE|CHARACTER\s+SET|CHARSET)\b/i;

function unquote(part: string): string {
  const p = part.trim();
  if (p.startsWith('"') && p.endsWith('"')) return p.slice(1, -1).replace(/""/g, '"');
  if ((p.startsWith('`') && p.endsWith('`')) || (p.startsWith('[') && p.endsWith(']'))) {
    return p.slice(1, -1);
  }
  return p;
}

function splitQualified(name: string): string[] {
  return (name.match(new RegExp(IDENT, 'g')) ?? []).map(unquote);
}

function identList(text: string | undefined): string[] {
  return (text ?? '')
    .split(',')
    .map((part) => unquote(part))
    .filter(Boolean);
}

function sqlString(value: string): string {
  return value.replace(/''/g, "'").replace(/\s+/g, ' ').trim();
}

/** Comment text from `-- ...` lines inside a fragment. */
function lineComments(fragment: string): string {
  return [...fragment.matchAll(/--([^\n]*)/g)].map((m) => m[1]!.trim()).filter(Boolean).join(' ');
}

/** Splits the body of CREATE TABLE ( ... ) into top-level segments. */
function tableBodySegments(statement: string, open: number): string[] {
  const segments: string[] = [];
  let depth = 0;
  let segment = '';
  for (let i = open; i < statement.length; i++) {
    const ch = statement[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = skipQuoted(statement, i, ch);
      segment += statement.slice(i, end);
      i = end - 1;
      continue;
    }
    if (ch === '-' && statement[i + 1] === '-') {
      const end = statement.indexOf('\n', i);
      const stop = end === -1 ? statement.length : end;
      segment += statement.slice(i, stop);
      i = stop - 1;
      continue;
    }
    if (ch === '(') {
      depth++;
      if (depth === 1) continue;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) {
        segments.push(segment);
        // A trailing comment after the closing paren's line belongs to the last column.
        return segments;
      }
    } else if (ch === ',' && depth === 1) {
      segments.push(segment);
      segment = '';
      continue;
    }
    if (depth >= 1) segment += ch;
  }
  return segments;
}

function parseCreateTable(statement: string, match: RegExpExecArray): ParsedTable {
  const name = splitQualified(match[1]!).join('.');
  const columns: ParsedColumn[] = [];
  const foreignKeys: ForeignKey[] = [];
  const open = match[0].length - 1;
  const segments = tableBodySegments(statement, open);

  for (const raw of segments) {
    // A comment on the segment's first line follows the previous column's comma.
    const firstBreak = raw.indexOf('\n');
    const head = firstBreak === -1 ? '' : raw.slice(0, firstBreak);
    const rest = firstBreak === -1 ? raw : raw.slice(firstBreak + 1);
    const leading = lineComments(head);
    const previous = columns.at(-1);
    if (leading && previous && head.trim().startsWith('--')) {
      previous.comment = [previous.comment, leading].filter(Boolean).join(' ');
    }
    const body = head.trim().startsWith('--') ? rest : raw;
    const definition = stripLeadingComments(body).replace(/--[^\n]*/g, ' ').replace(/\s+/g, ' ').trim();
    if (!definition) continue;

    const fk = TABLE_FK.exec(definition);
    if (fk) {
      foreignKeys.push({
        columns: identList(fk[1]),
        refTable: splitQualified(fk[2]!).join('.'),
        refColumns: identList(fk[3]),
      });
      continue;
    }
    if (CONSTRAINT_START.test(definition)) continue;

    const nameMatch = new RegExp(`^(${IDENT})\\s*(.*)$`, 's').exec(definition);
    if (!nameMatch || columns.length >= PARSE_LIMITS.maxColumns) continue;
    const columnName = unquote(nameMatch[1]!);
    const after = nameMatch[2] ?? '';
    const typeEnd = TYPE_END.exec(` ${after}`);
    const type = (typeEnd ? ` ${after}`.slice(0, typeEnd.index) : after).trim().slice(0, 100);
    const comments = [lineComments(body)];
    const mysqlComment = /\bCOMMENT\s+'((?:[^']|'')*)'/i.exec(after);
    if (mysqlComment) comments.push(sqlString(mysqlComment[1]!));
    const ref = INLINE_REF.exec(after);
    if (ref) {
      foreignKeys.push({
        columns: [columnName],
        refTable: splitQualified(ref[1]!).join('.'),
        refColumns: identList(ref[2]),
      });
    }
    columns.push({
      name: columnName,
      type: type || 'unknown',
      comment: comments.filter(Boolean).join(' ').slice(0, 500),
    });
  }
  return { name, description: '', columns, foreignKeys };
}

function findTable(tables: Map<string, ParsedTable>, qualified: string[]): ParsedTable | undefined {
  const key = qualified.join('.').toLowerCase();
  const exact = tables.get(key);
  if (exact) return exact;
  const last = qualified.at(-1)?.toLowerCase();
  const matches = [...tables.values()].filter((t) => t.name.split('.').at(-1)?.toLowerCase() === last);
  return matches.length === 1 ? matches[0] : undefined;
}

/** Extracts tables from SQL DDL text. */
export function parseSqlSchema(sql: string): ParsedTable[] {
  const tables = new Map<string, ParsedTable>();
  const later: string[] = [];
  for (const raw of splitSqlStatements(sql)) {
    const statement = stripLeadingComments(raw);
    const create = CREATE_TABLE.exec(statement);
    if (create) {
      const table = parseCreateTable(statement, create);
      const key = table.name.toLowerCase();
      if (!tables.has(key) && table.columns.length > 0) {
        if (tables.size >= PARSE_LIMITS.maxTables) {
          throw new SchemaParseError(
            `The schema has more than ${PARSE_LIMITS.maxTables} tables. Export only the tables the assistant needs`,
          );
        }
        tables.set(key, table);
      }
    } else if (/^(COMMENT|ALTER)\b/i.test(statement)) {
      later.push(statement);
    }
  }
  for (const statement of later) {
    const comment = COMMENT_ON.exec(statement);
    if (comment) {
      const parts = splitQualified(comment[2]!);
      const text = sqlString(comment[3]!).slice(0, 500);
      if (comment[1]!.toUpperCase() === 'TABLE') {
        const table = findTable(tables, parts);
        if (table) table.description = text;
      } else {
        const table = findTable(tables, parts.slice(0, -1));
        const column = table?.columns.find((c) => c.name.toLowerCase() === parts.at(-1)?.toLowerCase());
        if (column) column.comment = text;
      }
      continue;
    }
    const fk = ALTER_FK.exec(statement);
    if (fk) {
      findTable(tables, splitQualified(fk[1]!))?.foreignKeys.push({
        columns: identList(fk[2]),
        refTable: splitQualified(fk[3]!).join('.'),
        refColumns: identList(fk[4]),
      });
    }
  }
  return [...tables.values()];
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function pick(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    for (const actual of Object.keys(record)) {
      if (actual.toLowerCase() === key) {
        const value = str(record[actual]);
        if (value) return value;
      }
    }
  }
  return undefined;
}

function toColumn(value: unknown, fallbackName?: string): ParsedColumn | undefined {
  if (typeof value === 'string' && fallbackName) return { name: fallbackName, type: value, comment: '' };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const name = pick(record, ['column_name', 'name', 'column', 'field']) ?? fallbackName;
  if (!name) return undefined;
  return {
    name,
    type: (pick(record, ['data_type', 'type', 'column_type', 'datatype', 'udt_name']) ?? 'unknown').slice(0, 100),
    comment: (pick(record, ['description', 'comment', 'column_comment', 'remarks']) ?? '').slice(0, 500),
  };
}

function columnsFrom(value: unknown): ParsedColumn[] {
  if (Array.isArray(value)) return value.map((v) => toColumn(v)).filter((c): c is ParsedColumn => !!c);
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>)
      .map(([key, v]) => toColumn(v, key))
      .filter((c): c is ParsedColumn => !!c);
  }
  return [];
}

function makeTable(name: string, columns: ParsedColumn[], description = ''): ParsedTable {
  return { name, description: description.slice(0, 1000), columns: columns.slice(0, PARSE_LIMITS.maxColumns), foreignKeys: [] };
}

/** Extracts tables from a JSON schema export. */
export function parseJsonSchema(data: unknown): ParsedTable[] {
  const rows = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && Array.isArray((data as { columns?: unknown }).columns)
      ? (data as { columns: unknown[] }).columns
      : undefined;
  if (rows && rows.length > 0 && rows.every((r) => r && typeof r === 'object' && !Array.isArray(r))) {
    const grouped = new Map<string, ParsedColumn[]>();
    for (const row of rows as Record<string, unknown>[]) {
      const tableName = pick(row, ['table_name', 'table', 'tablename']);
      const column = toColumn(row);
      if (!tableName || !column) continue;
      const schema = pick(row, ['table_schema', 'schema', 'schemaname']);
      const key = schema && !['public', 'dbo', 'main'].includes(schema) ? `${schema}.${tableName}` : tableName;
      grouped.set(key, [...(grouped.get(key) ?? []), column]);
    }
    if (grouped.size > 0) return [...grouped].map(([name, columns]) => makeTable(name, columns));
  }
  if (!data || typeof data !== 'object') return [];
  const record = data as Record<string, unknown>;
  const tablesValue = record.tables ?? record.Tables;
  if (Array.isArray(tablesValue)) {
    return tablesValue
      .map((t) => {
        if (!t || typeof t !== 'object') return undefined;
        const tr = t as Record<string, unknown>;
        const name = pick(tr, ['name', 'table_name', 'table']);
        const columns = columnsFrom(tr.columns ?? tr.fields);
        return name && columns.length ? makeTable(name, columns, pick(tr, ['description', 'comment'])) : undefined;
      })
      .filter((t): t is ParsedTable => !!t);
  }
  const map = tablesValue && typeof tablesValue === 'object' ? (tablesValue as Record<string, unknown>) : record;
  return Object.entries(map)
    .map(([name, value]) => {
      const columns = columnsFrom(
        value && typeof value === 'object' && !Array.isArray(value) && 'columns' in value
          ? (value as { columns: unknown }).columns
          : value,
      );
      return columns.length ? makeTable(name, columns) : undefined;
    })
    .filter((t): t is ParsedTable => !!t);
}

/** Parses schema text from an uploaded or pasted export. */
export function parseSchemaText(text: string, fileName = ''): ParsedTable[] {
  const content = text.replace(/^﻿/, '');
  const isJson = fileName.toLowerCase().endsWith('.json') || /^\s*[[{]/.test(content);
  let tables: ParsedTable[];
  if (isJson) {
    let data: unknown;
    try {
      data = JSON.parse(content);
    } catch {
      if (fileName.toLowerCase().endsWith('.json')) throw new SchemaParseError('The file is not valid JSON');
    }
    tables = data === undefined ? parseSqlSchema(content) : parseJsonSchema(data);
  } else {
    tables = parseSqlSchema(content);
  }
  if (tables.length === 0) {
    throw new SchemaParseError(
      'No tables found. Use a schema export with CREATE TABLE statements (for example pg_dump --schema-only or mysqldump --no-data), or JSON with table and column names',
    );
  }
  if (tables.length > PARSE_LIMITS.maxTables) {
    throw new SchemaParseError(
      `The schema has more than ${PARSE_LIMITS.maxTables} tables. Export only the tables the assistant needs`,
    );
  }
  return tables;
}
