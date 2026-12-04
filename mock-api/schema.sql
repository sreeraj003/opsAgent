-- Schema of the mock company sales database served by mock-api.
-- Import this file in Settings > Data sources > Tables (dialect: SQLite).

CREATE TABLE regions (
  region_id integer PRIMARY KEY,
  region_name text NOT NULL, -- e.g. Kerala, Karnataka, Gulf
  zone text, -- South, West, North, East or International
  country text -- country name
);

CREATE TABLE sales_reps (
  sales_rep_id integer PRIMARY KEY,
  full_name text NOT NULL,
  email text, -- work email (personal data: hide it in Settings)
  region_id integer REFERENCES regions(region_id),
  hire_date text, -- YYYY-MM-DD
  is_active integer -- 1 = currently employed, 0 = left
);

CREATE TABLE customers (
  customer_id integer PRIMARY KEY,
  customer_name text NOT NULL, -- company name
  segment text, -- enterprise, mid-market or small-business
  city text,
  region_id integer REFERENCES regions(region_id),
  email text, -- contact email (personal data: hide it in Settings)
  phone text, -- contact phone (personal data: hide it in Settings)
  signup_date text -- YYYY-MM-DD
);

CREATE TABLE products (
  product_id integer PRIMARY KEY,
  product_name text NOT NULL,
  category text, -- hardware, software or services
  brand text,
  unit_price numeric, -- list price in INR
  unit_cost numeric, -- our cost per unit in INR; profit = revenue - cost
  is_active integer -- 1 = on sale, 0 = discontinued
);

CREATE TABLE orders (
  order_id integer PRIMARY KEY,
  customer_id integer REFERENCES customers(customer_id),
  sales_rep_id integer REFERENCES sales_reps(sales_rep_id),
  order_date text, -- YYYY-MM-DD
  status text, -- pending, paid, shipped, delivered or cancelled
  channel text, -- online, direct or partner
  payment_method text, -- card, upi, bank_transfer or invoice
  total_amount numeric -- sum of the order's line_total, in INR
);

CREATE TABLE order_items (
  order_item_id integer PRIMARY KEY,
  order_id integer REFERENCES orders(order_id),
  product_id integer REFERENCES products(product_id),
  quantity integer,
  unit_price numeric, -- price charged per unit in INR, before discount
  discount_pct numeric, -- discount in percent, 0 to 20
  line_total numeric -- quantity x unit_price x (1 - discount_pct / 100), in INR
);
