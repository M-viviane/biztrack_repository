// Each sale records the cost at the time of sale, so profit reports stay
// right after prices change. Products are loaded once, duplicate lines are
// merged, inactive products are refused, and the total is computed on the
// server only.
//
// Goes through the real Express app over HTTP, with a fake Prisma client.
// Money comes back from the "database" as Decimal, like real Prisma, and
// stock is taken with one conditional updateMany (src/services/stockService.js).

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { tokenFor, withSessionUsers } = require("./helpers/session");

process.env.JWT_SECRET = "test-only-secret";

const { Decimal, sumMoney, toMoney } = require("../src/utils/money");

// A money value as its 2-decimal string ("300.00"), or null.
const money = (value) => (value === null ? null : toMoney(value).toFixed(2));

// ---- Fake Prisma ------------------------------------------------------------
let db;

const record = (name, args) => db.calls.push({ name, args });

const models = {
  product: {
    findMany: async (args) => {
      record("product.findMany", args);
      return db.products.filter((p) => args.where.id.in.includes(p.id)).map((p) => ({ ...p }));
    },
    findUnique: async (args) => {
      record("product.findUnique", args);
      return db.products.find((p) => p.id === args.where.id) ?? null;
    },
  },
  inventory: {
    findUnique: async ({ where }) => {
      const row = db.inventory.find((r) => r.productId === where.productId);
      return row ? { ...row } : null;
    },
    // Like UPDATE ... WHERE product_id = $id AND quantity >= $qty.
    updateMany: async ({ where, data }) => {
      const row = db.inventory.find(
        (r) => r.productId === where.productId && r.quantity >= where.quantity.gte
      );
      if (!row) return { count: 0 };
      row.quantity -= data.quantity.decrement;
      return { count: 1 };
    },
  },
  sale: {
    create: async ({ data }) => {
      const row = { id: db.sales.length + 1, ...data };
      db.sales.push(row);
      return row;
    },
    aggregate: async () => ({
      _sum: {
        total_amount: db.sales.length ? sumMoney(db.sales.map((s) => s.total_amount)) : null,
      },
    }),
  },
  saleItem: {
    create: async ({ data }) => {
      db.saleItems.push(data);
      return data;
    },
    findMany: async () =>
      db.saleItems.map(({ quantity, unit_cost, returned_quantity = 0 }) => ({
        quantity,
        unit_cost,
        returned_quantity,
      })),
  },
  // No returns in these tests (test/voidAndReturns.test.js covers them).
  saleReturn: {
    aggregate: async () => ({ _sum: { total_amount: null } }),
  },
  inventoryMovement: { create: async ({ data }) => data },
  expense: {
    aggregate: async () => ({ _sum: { amount: db.expenses === null ? null : db.expenses } }),
  },
  // The auth middleware's lookup of the logged-in user (see tokenFor).
  user: withSessionUsers({}),
  // Audit rows (test/auditLogs.test.js checks their content).
  auditLog: { create: async ({ data }) => data },
};

const fakePrisma = { ...models, $transaction: async (fn) => fn(models) };

const prismaPath = path.join(__dirname, "..", "src", "config", "prisma.js");
require.cache[prismaPath] = {
  id: prismaPath,
  filename: prismaPath,
  loaded: true,
  exports: fakePrisma,
};

const app = require("../src/app");

let server;
let baseUrl;

before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

beforeEach(() => {
  db = {
    products: [
      { id: 1, name: "Soap", isActive: true, selling_price: new Decimal("500"), cost_price: new Decimal("300") },
      { id: 2, name: "Rice", isActive: true, selling_price: new Decimal("1200"), cost_price: new Decimal("900") },
      { id: 3, name: "Old soap", isActive: false, selling_price: new Decimal("400"), cost_price: new Decimal("200") },
      { id: 4, name: "Gift", isActive: true, selling_price: new Decimal("100"), cost_price: null },
    ],
    inventory: [
      { productId: 1, quantity: 50 },
      { productId: 2, quantity: 3 },
      { productId: 3, quantity: 5 },
      { productId: 4, quantity: 5 },
    ],
    sales: [],
    saleItems: [],
    expenses: null,
    calls: [],
  };
});

const call = async (method, url, body, role = "STAFF") => {
  const res = await fetch(baseUrl + url, {
    method,
    headers: {
      Authorization: `Bearer ${tokenFor(role)}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

const sell = (items, extra = {}) => call("POST", "/api/sales", { items, ...extra });

const stockOf = (productId) => db.inventory.find((r) => r.productId === productId).quantity;

// ---- unit_cost is stored at checkout ---------------------------------------
test("each sale line stores the product's cost at checkout", async () => {
  const res = await sell([
    { productId: 1, quantity: 2 },
    { productId: 2, quantity: 1 },
  ]);

  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.deepEqual(
    db.saleItems.map((line) => [line.product_id, line.quantity, money(line.unit_cost)]),
    [
      [1, 2, "300.00"],
      [2, 1, "900.00"],
    ]
  );
  assert.ok(db.saleItems.every((line) => Decimal.isDecimal(line.unit_cost)));
});

test("a later cost change does not change the cost of earlier sales", async () => {
  await sell([{ productId: 1, quantity: 1 }]);
  db.products[0].cost_price = new Decimal("350"); // the supplier raised the price
  await sell([{ productId: 1, quantity: 1 }]);

  assert.deepEqual(
    db.saleItems.map((line) => money(line.unit_cost)),
    ["300.00", "350.00"]
  );
});

test("a product with no cost set is sold, with unit_cost null (not 0)", async () => {
  const res = await sell([{ productId: 4, quantity: 1 }]);

  assert.equal(res.status, 201);
  assert.equal(db.saleItems[0].unit_cost, null);
});

// ---- Products are loaded once ------------------------------------------------
test("products are loaded with ONE findMany({ where: { id: { in } } }), never one by one", async () => {
  await sell([
    { productId: 2, quantity: 1 },
    { productId: 1, quantity: 1 },
    { productId: 1, quantity: 2 },
  ]);

  const productCalls = db.calls.filter((c) => c.name.startsWith("product."));
  assert.equal(productCalls.length, 1);
  assert.equal(productCalls[0].name, "product.findMany");
  assert.deepEqual(productCalls[0].args, { where: { id: { in: [2, 1] } } });
});

// ---- Inactive products and duplicate lines ---------------------------------
test("duplicate lines for one product are merged into one line", async () => {
  const res = await sell([
    { productId: 1, quantity: 2 },
    { productId: 2, quantity: 1 },
    { productId: 1, quantity: 3 },
  ]);

  assert.equal(res.status, 201);
  assert.deepEqual(
    db.saleItems.map((line) => [line.product_id, line.quantity, money(line.total_price)]),
    [
      [1, 5, "2500.00"],
      [2, 1, "1200.00"],
    ]
  );
  assert.equal(money(db.sales[0].total_amount), "3700.00");
  assert.equal(stockOf(1), 45);
});

test("merged lines are checked against the stock together", async () => {
  // 2 + 2 = 4 asked, 3 in stock: refused although each line alone would fit.
  const res = await sell([
    { productId: 2, quantity: 2 },
    { productId: 2, quantity: 2 },
  ]);

  assert.equal(res.status, 409);
  assert.match(res.body.error.message, /Insufficient stock for product 2/);
  assert.equal(db.sales.length, 0);
  assert.equal(stockOf(2), 3);
});

test("an inactive product is refused (409) and nothing is saved", async () => {
  const res = await sell([
    { productId: 1, quantity: 1 },
    { productId: 3, quantity: 1 },
  ]);

  assert.equal(res.status, 409);
  assert.equal(res.body.error.message, "Product 3 is inactive and cannot be sold");
  assert.equal(db.sales.length, 0);
  assert.equal(db.saleItems.length, 0);
  assert.equal(stockOf(1), 50);
});

test("an unknown product is 404 and nothing is saved", async () => {
  const res = await sell([
    { productId: 1, quantity: 1 },
    { productId: 99, quantity: 1 },
  ]);

  assert.equal(res.status, 404);
  assert.equal(res.body.error.message, "Product 99 not found");
  assert.equal(db.sales.length, 0);
});

test("merged quantities too large for the column are a 400 from Zod", async () => {
  const res = await sell([
    { productId: 1, quantity: 2147483647 },
    { productId: 1, quantity: 1 },
  ]);

  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, "VALIDATION_ERROR");
  assert.match(res.body.error.details[0].message, /Total quantity for product 1 is too large/);
  assert.equal(db.calls.length, 0);
});

// ---- The total is computed on the server only --------------------------------
test("prices, costs and totals sent by the client are ignored", async () => {
  const res = await sell(
    [
      {
        productId: 1,
        quantity: 2,
        unitPrice: 1,
        unit_price: 1,
        price: 1,
        unit_cost: 0,
        total_price: 2,
      },
    ],
    { total_amount: 2, totalAmount: 2, total: 2 }
  );

  assert.equal(res.status, 201);
  assert.equal(res.body.data.total_amount, "1000.00"); // 2 x 500 from the database
  const line = db.saleItems[0];
  assert.deepEqual(
    {
      sale_id: line.sale_id,
      product_id: line.product_id,
      quantity: line.quantity,
      unit_price: money(line.unit_price),
      total_price: money(line.total_price),
      unit_cost: money(line.unit_cost),
    },
    {
      sale_id: 1,
      product_id: 1,
      quantity: 2,
      unit_price: "500.00",
      total_price: "1000.00",
      unit_cost: "300.00",
    }
  );
  assert.deepEqual(Object.keys(line).sort(), [
    "product_id",
    "quantity",
    "sale_id",
    "total_price",
    "unit_cost",
    "unit_price",
  ]);
});

// ---- Profit uses the stored cost ---------------------------------------------
test("the profit report uses the cost saved with each sale, not today's cost", async () => {
  await sell([{ productId: 1, quantity: 2 }]); // cost 2 x 300 = 600
  db.products[0].cost_price = new Decimal("450"); // cost changes after the sale
  await sell([{ productId: 4, quantity: 1 }]); // no cost known
  db.expenses = new Decimal("100");

  const res = await call("GET", "/api/reports/profit", undefined, "MANAGER");

  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, {
    revenue: "1100.00",
    grossSales: "1100.00",
    returns: "0.00",
    totalExpenses: "100.00",
    // revenue - cost of goods sold - expenses: 1100 - 600 - 100
    profit: "400.00",
    costOfGoodsSold: "600.00",
    grossProfit: "500.00",
    salesLinesWithoutCost: 1,
  });
});

test("cost of goods sold adds decimal costs exactly", async () => {
  db.saleItems = Array.from({ length: 10 }, () => ({ quantity: 1, unit_cost: new Decimal("0.10") }));
  db.saleItems.push({ quantity: 3, unit_cost: new Decimal("0.20") });

  const res = await call("GET", "/api/reports/profit", undefined, "MANAGER");

  assert.equal(res.body.data.costOfGoodsSold, "1.60"); // not 1.6000000000000003
});

// ---- Migration -----------------------------------------------------------------
test("the migration adds sale_items.unit_cost as DECIMAL(12,2) without touching data", () => {
  const migrations = path.join(__dirname, "..", "prisma", "migrations");
  const folder = fs.readdirSync(migrations).find((name) => name.endsWith("_sale_items_unit_cost"));
  assert.ok(folder, "migration exists");

  const sql = fs.readFileSync(path.join(migrations, folder, "migration.sql"), "utf8");
  assert.match(sql, /ALTER TABLE "sale_items" ADD COLUMN "unit_cost" DECIMAL\(12,2\);/);
  assert.doesNotMatch(sql, /UPDATE|DROP|NOT NULL/);

  const schema = fs.readFileSync(path.join(__dirname, "..", "prisma", "schema.prisma"), "utf8");
  assert.match(schema, /unit_cost\s+Decimal\?\s+@db\.Decimal\(12, 2\)/);
});
