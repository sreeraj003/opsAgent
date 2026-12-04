-- Schema of the mock company database served by mock-api.
-- Import this file in Settings > Data sources > Tables.

CREATE TABLE customers (
  id integer PRIMARY KEY,
  name text NOT NULL, -- company name
  country text, -- ISO country code, e.g. IN, US, DE
  segment text, -- enterprise, mid-market or small-business
  email text, -- contact email (personal data: hide it in Settings)
  created_at text -- signup date, YYYY-MM-DD
);

CREATE TABLE products (
  id integer PRIMARY KEY,
  name text NOT NULL,
  category text, -- hardware, software or services
  unit_price numeric -- list price in USD
);

CREATE TABLE orders (
  id integer PRIMARY KEY,
  customer_id integer REFERENCES customers(id),
  order_date text, -- YYYY-MM-DD
  status text, -- pending, paid, shipped or cancelled
  total numeric -- order value in USD
);

CREATE TABLE order_items (
  id integer PRIMARY KEY,
  order_id integer REFERENCES orders(id),
  product_id integer REFERENCES products(id),
  quantity integer,
  line_total numeric -- quantity x unit price in USD
);
