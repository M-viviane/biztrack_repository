// Paginated lists on REAL PostgreSQL, through the real app (HTTP, auth,
// Zod, services, the business scope): totals, page boundaries, Kigali day
// boundaries of the date ranges, case-insensitive product search, the
// category and active filters, and the new indexes.
// Unit tests of the same rules (exact Prisma arguments): listPagination.test.js
//
// Two new businesses: P has the data that is listed; Q has the SAME kinds
// of rows on the same dates, so every total also proves that another
// business's rows are never counted.
//
// Runs only when SEED_TEST_DATABASE_URL is set, on a migrated database named
// biztrack_<name>_test (checked before connecting and with
// current_database()). It only adds rows (two new businesses).
//
//   npm run db:test-database -- test biztrack_pagination_test test/listPagination.db.test.js

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
  checkTestDatabaseUrl,
  assertConnectedDatabase,
  prismaCurrentDatabase,
} = require("../scripts/testDatabaseGuard");

const url = process.env.SEED_TEST_DATABASE_URL;
const expectedDatabase = url ? checkTestDatabaseUrl(url) : null;
const skip = url ? false : "SEED_TEST_DATABASE_URL is not set";

if (url) {
  // Before the app is loaded: it reads DATABASE_URL once.
  process.env.DATABASE_URL = url;
  process.env.JWT_SECRET ||= crypto.randomBytes(32).toString("hex");
  process.env.API_RATE_LIMIT_MAX = "1000000";
  process.env.NODE_ENV = "test";
}

const TAG = crypto.randomBytes(4).toString("hex").toUpperCase();
const PASSWORD = `pw-${crypto.randomBytes(12).toString("base64url")}`;

let app;
let prisma;
let tenancy;
let server;
let baseUrl;
let token;
const P = {};
const Q = {};

const get = async (path) => {
  const res = await fetch(baseUrl + path, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return { status: res.status, body: await res.json() };
};

const page = async (path) => {
  const res = await get(path);
  assert.equal(res.status, 200, `${path}: ${JSON.stringify(res.body)}`);
  assert.deepEqual(Object.keys(res.body), ["data", "meta"], path);
  return res.body;
};

// A Kigali time (UTC+2) as a Date.
const kigali = (dayAndTime) => new Date(`${dayAndTime}+02:00`);

// The date-range edges every dated list is checked against.
// Kigali days: 2026-11-30, 2026-12-01, 2026-12-02.
const EDGE_TIMES = [
  "2026-11-30T23:59:59", // the day before
  "2026-12-01T00:00:00", // first instant of the day
  "2026-12-01T12:00:00",
  "2026-12-01T23:59:59", // last second of the day
  "2026-12-02T00:00:00", // the day after
];

// One business with its data. Everything is created inside that business.
const createBusinessData = async (label) => {
  const business = await prisma.business.create({
    data: { name: `Pagination ${label} ${TAG}` },
  });
  const ids = { businessId: business.id };

  await tenancy.runWithBusiness(business.id, async () => {
    const c1 = await prisma.category.create({ data: { name: `Drinks ${TAG}` } });
    const c2 = await prisma.category.create({ data: { name: `Snacks ${TAG}` } });
    ids.categories = [c1.id, c2.id];

    const product = (name, sku, extra = {}) =>
      prisma.product.create({
        data: { name, sku, cost_price: "1.00", selling_price: "2.00", ...extra },
      });

    // 25 widgets: three pages of 10, 10 and 5.
    ids.widgets = [];
    for (let i = 1; i <= 25; i += 1) {
      const n = String(i).padStart(2, "0");
      const w = await product(`Widget ${n}`, `WID-${n}`, {
        category_id: c2.id,
        selling_price: `${100 - i}.00`,
      });
      ids.widgets.push(w.id);
    }
    // Search targets: "cola" is in the NAME of one and the SKU of another.
    ids.colaClassic = (await product("Cola Classic", "DRK-001", { category_id: c1.id })).id;
    ids.orangeSoda = (await product("Orange Soda", "COLA-77", { category_id: c1.id })).id;
    ids.retiredCola = (
      await product("Retired Cola", "OLD-1", { category_id: c1.id, isActive: false })
    ).id;
    // Wildcard characters must be searched literally.
    ids.juice = (await product("100% Juice", "J_1", { category_id: c1.id })).id;

    // One row per edge time on every dated list.
    for (const [i, time] of EDGE_TIMES.entries()) {
      const when = kigali(time);
      const amount = `${(i + 1) * 10}.00`;
      await prisma.sale.create({ data: { total_amount: amount, sale_date: when } });
      await prisma.purchase.create({ data: { total_amount: amount, purchase_date: when } });
      await prisma.expense.create({
        data: { title: `Expense ${i} ${TAG}`, amount, expenseDate: when },
      });
      await prisma.inventoryMovement.create({
        data: { productId: ids.colaClassic, quantity: i + 1, type: "IN", createdAt: when },
      });
    }
  });
  return ids;
};

before(async () => {
  if (skip) return;
  app = require("../src/app");
  prisma = require("../src/config/prisma");
  tenancy = require("../src/config/tenantContext");
  const { seed } = require("../prisma/seed");
  const { hashPassword } = require("../src/utils/password");

  // Before anything is written: the app's client must be on the test database.
  await assertConnectedDatabase(prismaCurrentDatabase(prisma), expectedDatabase);

  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  await seed(prisma, { NODE_ENV: "test" }, () => {}); // roles only

  Object.assign(P, await createBusinessData("P"));
  Object.assign(Q, await createBusinessData("Q"));

  // P's admin, logged in through the API.
  const adminRole = await prisma.role.findUnique({ where: { name: "ADMIN" } });
  const email = `pagination-${TAG.toLowerCase()}@example.com`;
  await tenancy.runWithBusiness(P.businessId, async () =>
    prisma.user.create({
      data: {
        name: "Admin P",
        email,
        password: await hashPassword(PASSWORD),
        role_id: adminRole.id,
        mustChangePassword: false,
      },
    }),
  );
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  token = body.data.accessToken;
});

after(async () => {
  if (skip) return;
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

test("pages of 10, 10 and 5; past the end is empty; no row twice; total is the filtered count", { skip }, async () => {
  const seen = [];
  for (const [n, size] of [[1, 10], [2, 10], [3, 5], [4, 0]]) {
    const body = await page(`/api/products?search=widget&sort=name&limit=10&page=${n}`);
    assert.deepEqual(body.meta, { page: n, limit: 10, total: 25 });
    assert.equal(body.data.length, size, `page ${n}`);
    seen.push(...body.data.map((p) => p.name));
  }
  const expected = Array.from({ length: 25 }, (_, i) => `Widget ${String(i + 1).padStart(2, "0")}`);
  assert.deepEqual(seen, expected, "every widget exactly once, in name order");
});

test("sorting asc and desc on real data", { skip }, async () => {
  const desc = await page("/api/products?search=widget&sort=name&order=desc&limit=3");
  assert.deepEqual(desc.data.map((p) => p.name), ["Widget 25", "Widget 24", "Widget 23"]);

  // selling_price is 99 - i: Widget 01 is the most expensive.
  const byPrice = await page("/api/products?search=widget&sort=selling_price&order=desc&limit=2");
  assert.deepEqual(byPrice.data.map((p) => p.name), ["Widget 01", "Widget 02"]);

  const sales = await page("/api/sales?sort=sale_date&order=asc&limit=100");
  const dates = sales.data.map((s) => new Date(s.sale_date).getTime());
  assert.deepEqual(dates, [...dates].sort((a, b) => a - b));
});

test("limit is capped at 100 and bad values are refused on the real stack", { skip }, async () => {
  assert.equal((await get("/api/products?limit=100")).status, 200);
  for (const query of ["limit=101", "page=0", "sort=password", "order=sideways"]) {
    const res = await get(`/api/products?${query}`);
    assert.equal(res.status, 400, query);
    assert.equal(res.body.error.code, "VALIDATION_ERROR");
  }
});

test("search by name or SKU, any case; only active products by default", { skip }, async () => {
  for (const term of ["cola", "COLA", "CoLa"]) {
    const body = await page(`/api/products?search=${term}&sort=name`);
    assert.deepEqual(body.data.map((p) => p.name), ["Cola Classic", "Orange Soda"], term);
    assert.equal(body.meta.total, 2);
  }
  // By SKU alone.
  const bySku = await page("/api/products?search=drk-0");
  assert.deepEqual(bySku.data.map((p) => p.id), [P.colaClassic]);

  // Retired: ADMIN asks for isActive=false.
  const retired = await page("/api/products?search=cola&isActive=false");
  assert.deepEqual(retired.data.map((p) => p.id), [P.retiredCola]);
  assert.equal(retired.meta.total, 1);
});

test("% and _ in a search are plain characters, not wildcards", { skip }, async () => {
  const percent = await page("/api/products?search=%25");
  assert.deepEqual(percent.data.map((p) => p.id), [P.juice]);
  const underscore = await page("/api/products?search=_");
  assert.deepEqual(underscore.data.map((p) => p.id), [P.juice]);
});

test("category filter, alone and combined with search, sort and paging", { skip }, async () => {
  const drinks = await page(`/api/products?categoryId=${P.categories[0]}&sort=name`);
  assert.deepEqual(
    drinks.data.map((p) => p.name),
    ["100% Juice", "Cola Classic", "Orange Soda"],
  );
  assert.equal(drinks.meta.total, 3);

  const combined = await page(
    `/api/products?categoryId=${P.categories[1]}&search=widget%201&sort=name&order=desc&limit=4&page=2`,
  );
  // Widgets 10-19 match "widget 1": desc order, second page of 4.
  assert.deepEqual(combined.meta, { page: 2, limit: 4, total: 10 });
  assert.deepEqual(combined.data.map((p) => p.name), ["Widget 15", "Widget 14", "Widget 13", "Widget 12"]);

  // Another business's category: nothing (scoped), not an error.
  const other = await page(`/api/products?categoryId=${Q.categories[0]}`);
  assert.deepEqual(other, { data: [], meta: { page: 1, limit: 20, total: 0 } });
});

test("date ranges use whole Kigali days on sales, purchases, expenses and movements", { skip }, async () => {
  const lists = [
    ["/api/sales", "sale_date"],
    ["/api/purchase", "purchase_date"],
    ["/api/expenses", "expenseDate"],
    ["/api/inventory/movements", "createdAt"],
    [`/api/inventory/movements/product/${P.colaClassic}`, "createdAt"],
  ];
  for (const [path, column] of lists) {
    const times = async (query) => {
      const body = await page(`${path}?${query}&sort=${column === "createdAt" ? "createdAt" : column}&order=asc&limit=100`);
      assert.equal(body.meta.total, body.data.length, `${path}?${query}: total = rows`);
      return body.data.map((row) => new Date(row[column]).getTime());
    };
    const at = (...indexes) => indexes.map((i) => kigali(EDGE_TIMES[i]).getTime());

    // The whole day of 2026-12-01: 00:00:00 to 23:59:59, nothing else.
    assert.deepEqual(await times("startDate=2026-12-01&endDate=2026-12-01"), at(1, 2, 3), path);
    assert.deepEqual(await times("startDate=2026-12-01"), at(1, 2, 3, 4), path);
    assert.deepEqual(await times("endDate=2026-12-01"), at(0, 1, 2, 3), path);
    // Exact instants: both ends included.
    assert.deepEqual(
      await times("startDate=2026-12-01T12:00:00%2B02:00&endDate=2026-12-02T00:00:00%2B02:00"),
      at(2, 3, 4),
      path,
    );
    // Q has the same five rows on the same dates: never counted for P.
    const all = await page(`${path}?limit=100`);
    assert.equal(all.meta.total, 5, `${path}: only P's rows`);
  }
});

test("date range with sort and paging, and total before paging", { skip }, async () => {
  const body = await page(
    "/api/sales?startDate=2026-11-30&endDate=2026-12-02&sort=total_amount&order=desc&limit=2&page=2",
  );
  assert.deepEqual(body.meta, { page: 2, limit: 2, total: 5 });
  assert.deepEqual(body.data.map((s) => s.total_amount), ["30.00", "20.00"]);
});

test("the list indexes exist", { skip }, async () => {
  const rows = await prisma.$queryRaw`
    SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`;
  const names = new Set(rows.map((r) => r.indexname));
  for (const index of [
    "sales_business_id_sale_date_idx",
    "purchases_business_id_purchase_date_idx",
    "expenses_business_id_expense_date_idx",
    "inventory_movements_business_id_created_at_idx",
    "product_business_id_name_idx",
    "product_business_id_category_id_idx",
    "product_business_id_is_active_idx",
    "product_business_id_sku_key",
  ]) {
    assert.ok(names.has(index), index);
  }
  for (const duplicate of [
    "expenses_business_id_idx",
    "inventory_movements_business_id_idx",
    "product_business_id_idx",
  ]) {
    assert.ok(!names.has(duplicate), `${duplicate} was dropped`);
  }
});
