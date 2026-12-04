import { describe, expect, it } from 'vitest';
import { parseSchemaText, SchemaParseError, splitSqlStatements } from './schemaParser.js';

const PG_DUMP = `--
-- PostgreSQL database dump
--
SET statement_timeout = 0;
CREATE FUNCTION public.touch() RETURNS trigger LANGUAGE plpgsql
    AS $$BEGIN NEW.updated_at = now(); RETURN NEW; END;$$;

CREATE TABLE public.orders (
    id integer NOT NULL,
    customer_id integer REFERENCES public.customers(id),
    total numeric(10,2) DEFAULT 0, -- order value in USD
    note text DEFAULT 'a;b',
    status text -- open | paid | refunded
);

COMMENT ON TABLE public.orders IS 'Customer orders; one row per order';
COMMENT ON COLUMN public.orders.note IS 'Free text from the customer''s checkout';

CREATE TABLE public.customers (
    id integer NOT NULL,
    "Full Name" text,
    CONSTRAINT customers_pkey PRIMARY KEY (id)
);

ALTER TABLE ONLY public.order_items
    ADD CONSTRAINT fk FOREIGN KEY (order_id) REFERENCES public.orders(id);
CREATE INDEX orders_status_idx ON public.orders USING btree (status);
`;

describe('parseSchemaText: SQL', () => {
  it('reads a pg_dump schema with types, comments and foreign keys', () => {
    const tables = parseSchemaText(PG_DUMP, 'schema.sql');
    expect(tables.map((t) => t.name)).toEqual(['public.orders', 'public.customers']);
    const orders = tables[0]!;
    expect(orders.description).toBe('Customer orders; one row per order');
    expect(orders.columns).toEqual([
      { name: 'id', type: 'integer', comment: '' },
      { name: 'customer_id', type: 'integer', comment: '' },
      { name: 'total', type: 'numeric(10,2)', comment: 'order value in USD' },
      { name: 'note', type: 'text', comment: "Free text from the customer's checkout" },
      { name: 'status', type: 'text', comment: 'open | paid | refunded' },
    ]);
    expect(orders.foreignKeys).toEqual([
      { columns: ['customer_id'], refTable: 'public.customers', refColumns: ['id'] },
    ]);
    expect(tables[1]!.columns.map((c) => c.name)).toEqual(['id', 'Full Name']);
  });

  it('reads mysqldump with inline comments and table-level keys', () => {
    const [t] = parseSchemaText(
      "CREATE TABLE `customers` (\n  `id` int NOT NULL AUTO_INCREMENT,\n  `email` varchar(254) NOT NULL COMMENT 'login; unique',\n  `region_id` int,\n  PRIMARY KEY (`id`),\n  CONSTRAINT `fk_r` FOREIGN KEY (`region_id`) REFERENCES `regions` (`id`)\n) ENGINE=InnoDB;",
    );
    expect(t!.columns).toEqual([
      { name: 'id', type: 'int', comment: '' },
      { name: 'email', type: 'varchar(254)', comment: 'login; unique' },
      { name: 'region_id', type: 'int', comment: '' },
    ]);
    expect(t!.foreignKeys).toEqual([{ columns: ['region_id'], refTable: 'regions', refColumns: ['id'] }]);
  });

  it('reads SQL Server scripts with GO batches', () => {
    const tables = parseSchemaText('CREATE TABLE [dbo].[Orders] (\n [Id] INT IDENTITY(1,1) NOT NULL,\n [Total] DECIMAL(10,2) NULL\n)\nGO\n');
    expect(tables[0]).toMatchObject({ name: 'dbo.Orders', columns: [{ name: 'Id', type: 'INT' }, { name: 'Total', type: 'DECIMAL(10,2)' }] });
  });

  it('splits statements safely', () => {
    expect(splitSqlStatements("SELECT 'a;b'; SELECT $f$;$f$; /* ; */ SELECT 1")).toHaveLength(3);
  });

  it('explains when nothing is found', () => {
    expect(() => parseSchemaText('SELECT 1; INSERT INTO t VALUES (1);')).toThrow(SchemaParseError);
  });
});

describe('parseSchemaText: JSON', () => {
  it('reads information_schema.columns exports', () => {
    const tables = parseSchemaText(
      JSON.stringify([
        { table_schema: 'public', table_name: 'orders', column_name: 'id', data_type: 'integer' },
        { table_schema: 'public', table_name: 'orders', column_name: 'status', data_type: 'text', column_comment: 'open or paid' },
        { table_schema: 'sales', table_name: 'leads', column_name: 'email', data_type: 'text' },
      ]),
      'columns.json',
    );
    expect(tables.map((t) => t.name)).toEqual(['orders', 'sales.leads']);
    expect(tables[0]!.columns[1]).toEqual({ name: 'status', type: 'text', comment: 'open or paid' });
  });

  it('reads { tables } and table maps, and rejects broken JSON', () => {
    expect(parseSchemaText(JSON.stringify({ tables: [{ name: 'o', description: 'Orders', columns: [{ name: 'id', type: 'int' }] }] }))[0]).toMatchObject({ name: 'o', description: 'Orders' });
    expect(parseSchemaText(JSON.stringify({ orders: { id: 'int', total: 'numeric' } }))[0]!.columns).toHaveLength(2);
    expect(() => parseSchemaText('{ nope', 's.json')).toThrow('not valid JSON');
  });
});
