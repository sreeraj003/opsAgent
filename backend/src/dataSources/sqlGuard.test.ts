import { describe, expect, it } from 'vitest';
import { guardSql, quoteIdent, SqlGuardError, type AllowedTable, type SqlDialect } from './sqlGuard.js';

function table(name: string, columns: string[], hidden: string[] = []): AllowedTable {
  return { name, columns: new Set(columns), hiddenColumns: new Set(hidden) };
}

const tables = [
  table('public.orders', ['id', 'customer_id', 'total', 'status', 'created_at']),
  table('public.customers', ['id', 'name', 'country'], ['email', 'password_hash']),
];

function check(sql: string, dialect: SqlDialect = 'postgresql', maxRows = 100) {
  return guardSql(sql, { dialect, tables, maxRows });
}

describe('guardSql accepts read-only queries on registered data', () => {
  it('adds a LIMIT and regenerates the SQL', () => {
    const result = check("SELECT status, count(*) AS n FROM orders WHERE status <> 'x' GROUP BY status ORDER BY n DESC");
    expect(result.sql).toMatch(/LIMIT 100$/);
    expect(result.tables).toEqual(['public.orders']);
  });

  it('lowers a LIMIT above the maximum and keeps a smaller one', () => {
    expect(check('SELECT id FROM orders LIMIT 5000').sql).toMatch(/LIMIT 100$/);
    expect(check('SELECT id FROM orders LIMIT 10 OFFSET 20').sql).toMatch(/LIMIT 10 OFFSET 20$/);
    expect(check('SELECT id FROM orders LIMIT 20, 5000', 'mysql').sql).toMatch(/LIMIT 20, 100$/);
  });

  it('allows joins, aliases, CTEs, subqueries and window functions', () => {
    expect(() =>
      check(
        'SELECT c.name, sum(o.total) AS revenue FROM public.orders o JOIN public.customers c ON c.id = o.customer_id GROUP BY c.name',
      ),
    ).not.toThrow();
    expect(() =>
      check("WITH paid AS (SELECT customer_id, total FROM orders WHERE status = 'paid') SELECT customer_id, sum(total) FROM paid GROUP BY customer_id"),
    ).not.toThrow();
    expect(() => check('SELECT id FROM orders WHERE customer_id IN (SELECT id FROM customers)')).not.toThrow();
    expect(() => check('SELECT id, row_number() OVER (ORDER BY total DESC) FROM orders')).not.toThrow();
    expect(() => check("SELECT date_trunc('month', created_at) AS m, count(*) FROM orders GROUP BY m")).not.toThrow();
  });

  it('uses TOP for SQL Server', () => {
    const result = check('SELECT TOP 500 id FROM orders', 'transactsql');
    expect(result.sql).toMatch(/^SELECT TOP 100 /);
    expect(check('SELECT id FROM orders', 'transactsql').sql).toMatch(/^SELECT TOP 100 /);
  });
});

describe('guardSql rejects', () => {
  it.each([
    ['DELETE FROM orders', /Only SELECT/],
    ['UPDATE orders SET total = 0', /Only SELECT/],
    ['DROP TABLE orders', /Only SELECT/],
    ['SELECT id FROM orders; DROP TABLE orders', /one statement/],
    ['SELECT id FROM orders; SELECT id FROM customers', /one statement/],
    ['SELECT id INTO copy FROM orders', /INTO/],
    ['SELECT id FROM orders UNION SELECT id FROM customers', /UNION/],
    ['SELECT pg_sleep(10)', /pg_sleep/],
    ["SELECT pg_read_file('/etc/passwd')", /pg_read_file/],
    ['SELECT id FROM users', /users is not available/],
    ['SELECT usename FROM pg_catalog.pg_user', /not available/],
    ['SELECT table_name FROM information_schema.tables', /not available/],
    ['SELECT email FROM customers', /email is not available/],
    ['SELECT c.password_hash FROM customers c', /password_hash is not available/],
    ['SELECT * FROM customers', /SELECT \*/],
    ['SELECT secret FROM orders', /secret is not available/],
    ['SELECT id FROM orders FOR UPDATE', /not valid/],
    ['', /empty/],
  ])('%s', (sql, message) => {
    expect(() => check(sql)).toThrow(SqlGuardError);
    expect(() => check(sql)).toThrow(message);
  });

  it('rejects MySQL file and sleep tricks', () => {
    expect(() => check("SELECT load_file('/etc/passwd')", 'mysql')).toThrow(/load_file/);
    expect(() => check('SELECT sleep(5) FROM orders', 'mysql')).toThrow(/sleep/);
    expect(() => check("SELECT id FROM orders INTO OUTFILE '/tmp/x'", 'mysql')).toThrow(SqlGuardError);
    expect(() => check('SELECT @@version', 'mysql')).toThrow(SqlGuardError);
  });

  it('rejects data-changing CTEs', () => {
    expect(() => check('WITH d AS (DELETE FROM orders RETURNING id) SELECT id FROM d')).toThrow(SqlGuardError);
  });

  it('rejects ambiguous unqualified tables', () => {
    const twoSchemas = [table('public.orders', ['id']), table('archive.orders', ['id'])];
    expect(() => guardSql('SELECT id FROM orders', { dialect: 'postgresql', tables: twoSchemas, maxRows: 5 })).toThrow(/more than one schema/);
    expect(() => guardSql('SELECT id FROM archive.orders', { dialect: 'postgresql', tables: twoSchemas, maxRows: 5 })).not.toThrow();
  });

  it('drops comments from the query that runs', () => {
    const result = check('SELECT id /* hello */ FROM orders -- bye');
    expect(result.sql).not.toContain('hello');
    expect(result.sql).not.toContain('bye');
  });
});

describe('quoteIdent', () => {
  it('quotes per dialect', () => {
    expect(quoteIdent('public.orders', 'postgresql')).toBe('"public"."orders"');
    expect(quoteIdent('orders', 'mysql')).toBe('`orders`');
    expect(quoteIdent('dbo.orders', 'transactsql')).toBe('[dbo].[orders]');
  });
});
