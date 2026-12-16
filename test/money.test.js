// Money is stored and calculated exactly, with two decimal places, so
// reports match receipts. See docs/adr/0001-money-as-decimal.md.
//
// - every money column is DECIMAL(12,2), changed by a migration
// - calculations use Decimal, never JS floats (0.1 + 0.2 must be 0.30)
// - input with more than 2 decimals is refused (400), not rounded
// - responses send money as a string with exactly 2 decimals: "1500.00"
//
// Uses a fake Prisma client (no real database).

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { tokenFor, withSessionUsers } = require("./helpers/session");

process.env.JWT_SECRET = "test-only-secret";

const {
  Decimal,
  formatMoney,
  lineTotal,
  sumMoney,
  toMoney,
  toMoneyOrNull,
  assertMoneyInRange,
  moneyJsonReplacer,
} = require("../src/utils/money");
const { money } = require("../src/validators/common");

// ---- Fake Prisma ------------------------------------------------------------------
// Prices come back from the "database" as Decimal, like real Prisma.
let prices; // productId -> selling price
let saved;
let salesRows;
let expenseRows;

const record =
  (table) =>
  async ({ data }) => {
    saved.push({ table, data });
    return { id: 100 + saved.length, ...data };
  };

const fakeModels = {
  product: {
    findUnique: async ({ where }) =>
      where.id in prices
        ? { id: where.id, isActive: true, selling_price: prices[where.id] }
        : null,
    // Sales load every product of the sale with ONE findMany (saleService.js).
    findMany: async ({ where }) =>
      where.id.in
        .filter((id) => id in prices)
        .map((id) => ({ id, isActive: true, selling_price: prices[id], cost_price: null })),
  },
  inventory: {
    findUnique: async ({ where }) => ({
      productId: where.productId,
      quantity: 1000,
    }),
    update: async () => ({}),
    // Sales take stock with one conditional updateMany (stockService.js).
    updateMany: async () => ({ count: 1 }),
    upsert: async () => ({}),
  },
  inventoryMovement: { create: async () => ({}) },
  sale: {
    create: record("sale"),
    findMany: async () => salesRows,
    aggregate: async () => ({
      _sum: {
        total_amount: salesRows.length
          ? sumMoney(salesRows.map((s) => s.total_amount))
          : null,
      },
    }),
    count: async () => salesRows.length,
  },
  saleItem: {
    create: record("saleItem"),
    // Cost of goods sold for the profit report (unit_cost saved with each line).
    findMany: async () => [],
  },
  // Partial returns: none in these tests.
  saleReturn: {
    findMany: async () => [],
    aggregate: async () => ({ _sum: { total_amount: null } }),
  },
  purchase: { create: record("purchase") },
  purchaseItem: { create: record("purchaseItem") },
  supplier: { findUnique: async ({ where }) => ({ id: where.id }) },
  user: withSessionUsers({
    findUnique: async ({ where }) => ({ id: where.id }),
  }),
  expense: {
    findMany: async () => expenseRows,
    aggregate: async () => ({
      _sum: {
        amount: expenseRows.length
          ? sumMoney(expenseRows.map((e) => e.amount))
          : null,
      },
    }),
  },
  // Audit rows (test/auditLogs.test.js checks their content).
  auditLog: { create: async ({ data }) => data },
};

const fakePrisma = {
  ...fakeModels,
  $transaction: async (fn) => fn(fakeModels),
};

const prismaPath = path.join(__dirname, "..", "src", "config", "prisma.js");
require.cache[prismaPath] = {
  id: prismaPath,
  filename: prismaPath,
  loaded: true,
  exports: fakePrisma,
};

const app = require("../src/app");
const saleService = require("../src/services/saleService");
const purchaseService = require("../src/services/purchaseService");
const reportService = require("../src/services/reportService");
const dashboardService = require("../src/services/dashboardService");

let server;
let baseUrl;

before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

beforeEach(() => {
  prices = {
    1: new Decimal("0.10"),
    2: new Decimal("0.20"),
    3: new Decimal("19.99"),
    4: new Decimal("1500"), // RWF: whole francs
  };
  saved = [];
  salesRows = [];
  expenseRows = [];
});

const post = async (url, body, role = "MANAGER") => {
  const res = await fetch(baseUrl + url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tokenFor(role)}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

const writesTo = (table) =>
  saved.filter((w) => w.table === table).map((w) => w.data);

// ---- Schema and migration -----------------------------------------------------------
const MONEY_COLUMNS = [
  ["product", "cost_price"],
  ["product", "selling_price"],
  ["purchases", "total amount"],
  ["purchase_items", "unit_cost"],
  ["purchase_items", "total_cost"],
  ["sales", "total_amount"],
  ["sale_items", "unit_price"],
  ["sale_items", "total_price"],
  ["Expense", "amount"],
];

// Money columns added after the money migration, each by its own migration.
const LATER_MONEY_COLUMNS = [
  ["sale_items", "unit_cost"], // 20261208120000_sale_items_unit_cost
  // 20261208140000_void_and_partial_returns
  ["sale_returns", "total_amount"],
  ["sale_return_items", "unit_price"],
  ["sale_return_items", "total_price"],
];

test("every money field in the schema is Decimal(12, 2)", () => {
  const schema = fs.readFileSync(
    path.join(__dirname, "..", "prisma", "schema.prisma"),
    "utf8",
  );
  const moneyFields = schema
    .split("\n")
    .filter((line) =>
      /^\s*(cost_price|selling_price|total_amount|unit_cost|total_cost|unit_price|total_price|amount)\s/.test(
        line,
      ),
    );

  assert.equal(
    moneyFields.length,
    MONEY_COLUMNS.length + LATER_MONEY_COLUMNS.length,
  );
  for (const line of moneyFields) {
    assert.match(line, /\bDecimal\??\s.*@db\.Decimal\(12, 2\)/, line.trim());
  }
});

test("the migration changes every money column to DECIMAL(12,2)", () => {
  const migrations = path.join(__dirname, "..", "prisma", "migrations");
  const folder = fs
    .readdirSync(migrations)
    .find((name) => name.endsWith("_money_decimal_12_2"));
  assert.ok(folder, "money migration folder exists");

  const sql = fs.readFileSync(
    path.join(migrations, folder, "migration.sql"),
    "utf8",
  );

  for (const [table, column] of MONEY_COLUMNS) {
    const tableBlock = sql.match(
      new RegExp(`ALTER TABLE "${table}"[\\s\\S]*?;`),
    );
    assert.ok(tableBlock, `ALTER TABLE "${table}" is in the migration`);
    assert.match(
      tableBlock[0],
      new RegExp(`"${column}" SET DATA TYPE DECIMAL\\(12,2\\)`),
      `${table}.${column}`,
    );
  }
});

test("the migration refuses values it would have to round (no silent loss)", () => {
  const migrations = path.join(__dirname, "..", "prisma", "migrations");
  const folder = fs
    .readdirSync(migrations)
    .find((name) => name.endsWith("_money_decimal_12_2"));
  const sql = fs.readFileSync(
    path.join(migrations, folder, "migration.sql"),
    "utf8",
  );

  assert.match(sql, /"amount" <> round\("amount", 2\)/);
  assert.match(sql, /RAISE EXCEPTION/);
  // The check runs before any column is changed.
  assert.ok(sql.indexOf("RAISE EXCEPTION") < sql.indexOf("ALTER TABLE"));
  // No explicit BEGIN/COMMIT: they hide the guard's message behind
  // "current transaction is aborted" (checked on a real Postgres).
  assert.doesNotMatch(sql, /^\s*(BEGIN|COMMIT)\s*;/m);
});

// ---- Helpers: no float arithmetic -------------------------------------------------
test("0.10 + 0.20 is exactly 0.30 (it is 0.30000000000000004 with JS floats)", () => {
  assert.equal(formatMoney(sumMoney(["0.10", "0.20"])), "0.30");
  assert.equal(formatMoney(sumMoney([0.1, 0.2])), "0.30");
});

test("line totals are exact", () => {
  assert.equal(formatMoney(lineTotal("19.99", 3)), "59.97");
  assert.equal(formatMoney(lineTotal("0.10", 7)), "0.70");
  assert.equal(formatMoney(lineTotal(new Decimal("1500"), 2)), "3000.00");
});

test("formatMoney always gives 2 decimals, and treats null as 0", () => {
  assert.equal(formatMoney(1500), "1500.00");
  assert.equal(formatMoney("7.5"), "7.50");
  assert.equal(formatMoney(null), "0.00");
  assert.equal(formatMoney(new Decimal("-12.3")), "-12.30");
});

test("toMoneyOrNull keeps a missing price as null and 0 as 0.00", () => {
  assert.equal(toMoneyOrNull(null), null);
  assert.equal(toMoneyOrNull(undefined), null);
  assert.equal(formatMoney(toMoneyOrNull(0)), "0.00");
});

test("toMoney rounds half up as a safety net", () => {
  assert.equal(formatMoney(toMoney("2.005")), "2.01");
  assert.equal(formatMoney(toMoney("2.004")), "2.00");
});

test("a computed total that does not fit DECIMAL(12,2) is refused with 409", () => {
  assertMoneyInRange("9999999999.99", "Total");
  assert.throws(
    () => assertMoneyInRange("10000000000.00", "Total"),
    (error) => error.statusCode === 409 && /too large/.test(error.message),
  );
});

// ---- Input validation --------------------------------------------------------------
const parseMoney = (value, options) => money("Price", options).safeParse(value);

test("money input accepts up to 2 decimals and outputs a string", () => {
  for (const [input, output] of [
    [19.99, "19.99"],
    ["19.99", "19.99"],
    [" 7.5 ", "7.5"],
    [1500, "1500"],
    ["0", "0"],
    ["9999999999.99", "9999999999.99"],
  ]) {
    const result = parseMoney(input);
    assert.ok(result.success, `${JSON.stringify(input)} is accepted`);
    assert.equal(result.data, output);
  }
});

test("money input with more than 2 decimals is refused, not rounded", () => {
  for (const input of [1.005, "1.005", 0.1 + 0.2]) {
    const result = parseMoney(input);
    assert.equal(result.success, false, `${input} is refused`);
    assert.match(result.error.issues[0].message, /at most 2 decimal places/);
  }
});

test("money input refuses negatives, text, exponents and too many digits", () => {
  const cases = [
    ["-1", /cannot be negative/],
    [-0.5, /cannot be negative/],
    ["abc", /at most 2 decimal places/],
    ["", /at most 2 decimal places/],
    ["1e3", /at most 2 decimal places/],
    [1e21, /at most 2 decimal places/],
    ["12345678901", /at most 10 digits/],
    [true, /must be a number/],
    [null, /must be a number/],
  ];
  for (const [input, message] of cases) {
    const result = parseMoney(input);
    assert.equal(result.success, false, `${JSON.stringify(input)} refused`);
    assert.equal(result.error.issues.length, 1, "one clear message");
    assert.match(result.error.issues[0].message, message);
  }
});

test("money input with positive: true refuses zero", () => {
  for (const input of [0, "0", "0.00", "00.0"]) {
    const result = parseMoney(input, { positive: true });
    assert.equal(result.success, false, `${input} refused`);
    assert.match(result.error.issues[0].message, /greater than 0/);
  }
  assert.ok(parseMoney("0.01", { positive: true }).success);
});

// ---- JSON responses ---------------------------------------------------------------
test("the JSON replacer sends every Decimal as a 2-decimal string", () => {
  const json = JSON.stringify(
    {
      price: new Decimal("1500"),
      nested: [{ total: new Decimal("0.3") }],
      missing: null,
      name: "1500",
      quantity: 3,
    },
    moneyJsonReplacer,
  );

  assert.deepEqual(JSON.parse(json), {
    price: "1500.00",
    nested: [{ total: "0.30" }],
    missing: null,
    name: "1500",
    quantity: 3,
  });
});

// ---- Sales and purchases end to end -------------------------------------------------
test("a sale of 0.10 + 0.20 is saved and returned as exactly 0.30", async () => {
  const res = await post(
    "/api/sales",
    {
      items: [
        { productId: 1, quantity: 1 },
        { productId: 2, quantity: 1 },
      ],
    },
    "STAFF",
  );

  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.data.total_amount, "0.30");

  const [sale] = writesTo("sale");
  assert.ok(Decimal.isDecimal(sale.total_amount), "saved as Decimal");
  assert.equal(sale.total_amount.toFixed(2), "0.30");
});

test("sale lines are saved as Decimal unit price and line total", async () => {
  await saleService.createSale({
    userId: 3,
    items: [{ productId: 3, quantity: 3 }],
  });

  const [line] = writesTo("saleItem");
  assert.ok(Decimal.isDecimal(line.unit_price));
  assert.ok(Decimal.isDecimal(line.total_price));
  assert.equal(line.unit_price.toFixed(2), "19.99");
  assert.equal(line.total_price.toFixed(2), "59.97");
  assert.equal(writesTo("sale")[0].total_amount.toFixed(2), "59.97");
});

test("a purchase with decimal unit costs is exact, sent as strings", async () => {
  const res = await post("/api/purchase", {
    supplierId: 1,
    items: [
      { productId: 1, quantity: 3, unitCost: "0.10" },
      { productId: 2, quantity: 1, unitCost: 0.2 },
    ],
  });

  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.data.total_amount, "0.50");

  const lines = writesTo("purchaseItem");
  assert.deepEqual(
    lines.map((l) => [l.unit_cost.toFixed(2), l.total_cost.toFixed(2)]),
    [
      ["0.10", "0.30"],
      ["0.20", "0.20"],
    ],
  );
});

test("a purchase unit cost with 3 decimals is a 400, and nothing is saved", async () => {
  const res = await post("/api/purchase", {
    supplierId: 1,
    items: [{ productId: 1, quantity: 1, unitCost: "1.005" }],
  });

  assert.equal(res.status, 400);
  assert.equal(res.body.error.details[0].field, "items.0.unitCost");
  assert.equal(saved.length, 0);
});

test("a purchase line total too large for DECIMAL(12,2) is a 400 from Zod", async () => {
  const res = await post("/api/purchase", {
    supplierId: 1,
    items: [{ productId: 4, quantity: 2, unitCost: "9999999999.99" }],
  });

  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, "VALIDATION_ERROR");
  assert.deepEqual(
    res.body.error.details.map((d) => [d.field, /too large/.test(d.message)]),
    [
      ["items.0", true],
      ["items", true],
    ],
  );
  assert.equal(saved.length, 0);
});

test("a purchase total too large for DECIMAL(12,2) is a 400, even if each line fits", async () => {
  const res = await post("/api/purchase", {
    supplierId: 1,
    items: [
      { productId: 1, quantity: 1, unitCost: "6000000000.00" },
      { productId: 2, quantity: 1, unitCost: "6000000000.00" },
    ],
  });

  assert.equal(res.status, 400);
  assert.deepEqual(
    res.body.error.details.map((d) => d.field),
    ["items"],
  );
  assert.match(
    res.body.error.details[0].message,
    /Purchase total is too large/,
  );
});

test("an invalid unit cost is reported once, without crashing the total check", async () => {
  const res = await post("/api/purchase", {
    supplierId: 1,
    items: [
      { productId: 1, quantity: 1, unitCost: "abc" },
      { productId: 2, quantity: 1, unitCost: "1.00" },
    ],
  });

  assert.equal(res.status, 400);
  assert.deepEqual(
    res.body.error.details.map((d) => d.field),
    ["items.0.unitCost"],
  );
});

test("the purchase service still refuses a total too large for the column (409)", async () => {
  await assert.rejects(
    purchaseService.createPurchase({
      supplierId: 1,
      userId: 2,
      items: [{ productId: 4, quantity: 2, unitCost: "9999999999.99" }],
    }),
    (error) => error.statusCode === 409 && /too large/.test(error.message),
  );
  assert.equal(saved.length, 0);
});

test("a sale whose total would not fit DECIMAL(12,2) is a 409, not a 500", async () => {
  prices[5] = new Decimal("9999999999.99");

  const res = await post(
    "/api/sales",
    { items: [{ productId: 5, quantity: 2 }] },
    "STAFF",
  );

  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, "CONFLICT");
  assert.match(res.body.error.message, /too large/);
  assert.equal(saved.length, 0);
});

// ---- Reports and dashboard ---------------------------------------------------------
test("reports add money exactly and return 2-decimal strings", async () => {
  const kigaliNoon = new Date("2026-12-01T10:00:00Z");
  salesRows = [
    { id: 1, total_amount: new Decimal("0.10"), sale_date: kigaliNoon },
    { id: 2, total_amount: new Decimal("0.20"), sale_date: kigaliNoon },
  ];
  expenseRows = [
    { id: 1, category: "RENT", amount: new Decimal("0.05") },
    { id: 2, category: "RENT", amount: new Decimal("0.05") },
  ];

  const summary = await reportService.getSalesSummary();
  assert.equal(summary.totalSales, "0.30");
  assert.deepEqual(summary.salesByDate, [
    {
      date: "2026-12-01",
      numberOfSales: 2,
      totalAmount: "0.30",
      numberOfReturns: 0,
      returnedAmount: "0.00",
      netAmount: "0.30",
    },
  ]);

  const expenses = await reportService.getExpenseSummary();
  assert.equal(expenses.totalExpenses, "0.10");
  assert.equal(expenses.expensesByCategory[0].totalAmount, "0.10");

  assert.deepEqual(await reportService.getRevenue(), {
    revenue: "0.30",
    grossSales: "0.30",
    returns: "0.00",
  });
  assert.deepEqual(await reportService.getProfit(), {
    revenue: "0.30",
    grossSales: "0.30",
    returns: "0.00",
    totalExpenses: "0.10",
    profit: "0.20",
    costOfGoodsSold: "0.00",
    grossProfit: "0.30",
    salesLinesWithoutCost: 0,
  });
});

test("reports with no rows return 0.00, not null", async () => {
  assert.deepEqual(await reportService.getProfit(), {
    revenue: "0.00",
    grossSales: "0.00",
    returns: "0.00",
    totalExpenses: "0.00",
    profit: "0.00",
    costOfGoodsSold: "0.00",
    grossProfit: "0.00",
    salesLinesWithoutCost: 0,
  });
});

test("dashboard money totals are 2-decimal strings", async () => {
  fakeModels.product.count = async () => 0;
  fakeModels.inventory.findMany = async () => [];
  salesRows = [{ id: 1, total_amount: new Decimal("100.10") }];
  expenseRows = [{ id: 1, amount: new Decimal("0.20") }];

  const dashboard = await dashboardService.getDashboard();
  assert.equal(dashboard.totalRevenue, "100.10");
  assert.equal(dashboard.totalExpenses, "0.20");
  assert.equal(dashboard.profit, "99.90");
});
