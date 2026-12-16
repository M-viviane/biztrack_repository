// List endpoints: page, limit (max 100), sort, order, date ranges, product
// search/category/active filters, and { data, meta: { page, limit, total } }.
//
// Goes through the real Express app over HTTP (auth, roles, Zod), with a
// fake Prisma client that RECORDS what each list asks the database for,
// so every test can check the exact where / orderBy / skip / take.
// Real PostgreSQL behaviour (totals, ranges, search) is checked in
// test/listPagination.db.test.js.

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { tokenFor, withSessionUsers } = require("./helpers/session");

process.env.JWT_SECRET = "test-only-secret";

// ---- Fake Prisma that records count/findMany --------------------------------
let calls;
let totals;

const model = (name) => ({
  count: async (args) => {
    calls.push({ model: name, method: "count", args });
    return totals[name] ?? 0;
  },
  findMany: async (args) => {
    calls.push({ model: name, method: "findMany", args });
    return [];
  },
  // GET /api/inventory/movements/product/:id checks the product first.
  findUnique: async () => ({ id: 1 }),
});

const MODELS = [
  "product",
  "sale",
  "purchase",
  "expense",
  "inventory",
  "inventoryMovement",
  "supplier",
  "category",
];
const fakePrisma = {
  $transaction: async (fn) => fn(fakePrisma),
  user: withSessionUsers(model("user")),
};
for (const name of MODELS) fakePrisma[name] = model(name);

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
const originalConsoleError = console.error;

before(async () => {
  console.error = () => {};
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  console.error = originalConsoleError;
});

beforeEach(() => {
  calls = [];
  totals = {};
});

const get = async (url, role = "ADMIN") => {
  const headers = role ? { Authorization: `Bearer ${tokenFor(role)}` } : {};
  const res = await fetch(baseUrl + url, { headers });
  return { status: res.status, body: await res.json() };
};

const ok = (res) => {
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
};

const badRequest = (res, field) => {
  assert.equal(res.status, 400, JSON.stringify(res.body));
  assert.equal(res.body.error.code, "VALIDATION_ERROR");
  if (field) {
    assert.ok(
      res.body.error.details.some((d) => d.location === "query" && d.field === field),
      `${field} in ${JSON.stringify(res.body.error.details)}`,
    );
  }
};

const callOf = (method) => {
  const call = calls.find((c) => c.method === method);
  assert.ok(call, `no ${method} call in ${JSON.stringify(calls)}`);
  return call;
};
const findManyArgs = () => callOf("findMany").args;
const countArgs = () => callOf("count").args;

// Start of a Kigali day (UTC+2) as a Date.
const kigaliDay = (day) => new Date(`${day}T00:00:00+02:00`);
const nextKigaliDay = (day) =>
  new Date(kigaliDay(day).getTime() + 24 * 60 * 60 * 1000);

// Every paginated list, with a role that may read it.
const LISTS = [
  "/api/products",
  "/api/sales",
  "/api/purchase",
  "/api/expenses",
  "/api/inventory",
  "/api/inventory/movements",
  "/api/inventory/movements/product/1",
  "/api/suppliers",
  "/api/category",
  "/api/users",
];

// ---- 1. default pagination ------------------------------------------------------
test("no query: page 1, 20 rows, the old order, and meta { page, limit, total }", async () => {
  totals.sale = 57;
  const body = ok(await get("/api/sales"));

  assert.deepEqual(body.meta, { page: 1, limit: 20, total: 57 });
  assert.deepEqual(body.data, []);
  const args = findManyArgs();
  assert.equal(args.skip, 0);
  assert.equal(args.take, 20);
  // Sales were newest first before pagination; still the default.
  assert.deepEqual(args.orderBy, [{ id: "desc" }]);
});

test("every list endpoint is paginated with the same meta", async () => {
  for (const url of LISTS) {
    calls = [];
    const body = ok(await get(url));
    assert.deepEqual(Object.keys(body), ["data", "meta"], url);
    assert.deepEqual(body.meta, { page: 1, limit: 20, total: 0 }, url);
    assert.equal(findManyArgs().take, 20, url);
  }
});

// ---- 2. moving between pages ------------------------------------------------------
test("page and limit become skip and take", async () => {
  totals.product = 95;
  for (const [page, limit, skip] of [
    [1, 10, 0],
    [2, 10, 10],
    [3, 25, 50],
    [10, 100, 900],
  ]) {
    calls = [];
    const body = ok(await get(`/api/products?page=${page}&limit=${limit}`));
    assert.deepEqual(body.meta, { page, limit, total: 95 });
    assert.equal(findManyArgs().skip, skip);
    assert.equal(findManyArgs().take, limit);
  }
});

// ---- 3 & 4. maximum limit, invalid page and limit ----------------------------------
test("limit 100 is allowed; 101 or more is a 400", async () => {
  ok(await get("/api/sales?limit=100"));
  assert.equal(findManyArgs().take, 100);

  for (const limit of ["101", "1000"]) {
    badRequest(await get(`/api/sales?limit=${limit}`), "limit");
  }
  assert.equal(calls.filter((c) => c.method === "findMany").length, 1);
});

test("invalid page and limit values are a 400 and nothing is read", async () => {
  for (const query of [
    "page=0",
    "page=-1",
    "page=abc",
    "page=1.5",
    "page=",
    "page=1000001",
    "page=1&page=2",
    "limit=0",
    "limit=-5",
    "limit=ten",
    "limit=2.5",
  ]) {
    calls = [];
    const field = query.split("=")[0];
    badRequest(await get(`/api/expenses?${query}`), field);
    assert.deepEqual(calls, [], `${query}: no database call`);
  }
});

// ---- 5 & 6. sorting ------------------------------------------------------------------
test("sort and order: asc and desc, with id as a stable tie-breaker", async () => {
  ok(await get("/api/sales?sort=sale_date&order=asc"));
  assert.deepEqual(findManyArgs().orderBy, [{ sale_date: "asc" }, { id: "asc" }]);

  calls = [];
  ok(await get("/api/sales?sort=total_amount&order=desc"));
  assert.deepEqual(findManyArgs().orderBy, [{ total_amount: "desc" }, { id: "desc" }]);

  calls = [];
  ok(await get("/api/products?sort=name"));
  assert.deepEqual(findManyArgs().orderBy, [{ name: "asc" }, { id: "asc" }]);

  calls = [];
  ok(await get("/api/inventory/movements?order=desc"));
  assert.deepEqual(findManyArgs().orderBy, [{ createdAt: "desc" }, { id: "desc" }]);
});

test("only listed sort fields and asc/desc are accepted (no unsafe sorting)", async () => {
  for (const [url, field] of [
    ["/api/products?sort=password", "sort"],
    ["/api/products?sort=businessId", "sort"],
    ["/api/users?sort=password", "sort"],
    ["/api/sales?sort=sale_date;DROP TABLE sales", "sort"],
    ["/api/sales?sort=user.email", "sort"],
    ["/api/expenses?sort=", "sort"],
    ["/api/sales?order=up", "order"],
    ["/api/sales?order=ASC", "order"],
    ["/api/sales?order=asc,desc", "order"],
  ]) {
    calls = [];
    badRequest(await get(url), field);
    assert.deepEqual(calls, [], url);
  }
});

test("unknown query parameters are a 400 naming the allowed ones", async () => {
  const res = await get("/api/sales?pageSize=10");
  badRequest(res);
  assert.match(res.body.error.details[0].message, /pageSize/);
  assert.match(res.body.error.details[0].message, /startDate/);

  // Date filters exist only where the list has a date.
  badRequest(await get("/api/suppliers?startDate=2026-12-01"));
  badRequest(await get("/api/products?startDate=2026-12-01"));
});

// ---- 7. date ranges -------------------------------------------------------------------
test("startDate / endDate filter the date column of sales, purchases, expenses and movements", async () => {
  const cases = [
    ["/api/sales", "sale_date"],
    ["/api/purchase", "purchase_date"],
    ["/api/expenses", "expenseDate"],
    ["/api/inventory/movements", "createdAt"],
    ["/api/inventory/movements/product/1", "createdAt"],
  ];
  for (const [url, column] of cases) {
    calls = [];
    ok(await get(`${url}?startDate=2026-12-01&endDate=2026-12-31`));
    const expected = {
      gte: kigaliDay("2026-12-01"),
      // The whole end day counts: < the next Kigali day.
      lt: nextKigaliDay("2026-12-31"),
    };
    assert.deepEqual(findManyArgs().where[column], expected, url);
    // total counts the same filtered rows.
    assert.deepEqual(countArgs().where, findManyArgs().where, url);
  }
});

test("only startDate, only endDate, and exact date-times", async () => {
  ok(await get("/api/sales?startDate=2026-12-05"));
  assert.deepEqual(findManyArgs().where.sale_date, { gte: kigaliDay("2026-12-05") });

  calls = [];
  ok(await get("/api/sales?endDate=2026-12-05"));
  assert.deepEqual(findManyArgs().where.sale_date, { lt: nextKigaliDay("2026-12-05") });

  calls = [];
  ok(
    await get(
      "/api/expenses?startDate=2026-12-05T08:00:00Z&endDate=2026-12-05T17:30:00%2B02:00",
    ),
  );
  assert.deepEqual(findManyArgs().where.expenseDate, {
    gte: new Date("2026-12-05T08:00:00Z"),
    lte: new Date("2026-12-05T17:30:00+02:00"),
  });

  // No dates: no date filter at all.
  calls = [];
  ok(await get("/api/purchase"));
  assert.deepEqual(findManyArgs().where, {});

  // Movements of one product keep the product filter with the dates.
  calls = [];
  ok(await get("/api/inventory/movements/product/7?startDate=2026-12-01"));
  assert.deepEqual(findManyArgs().where, {
    productId: 7,
    createdAt: { gte: kigaliDay("2026-12-01") },
  });
});

test("invalid dates and an end before the start are a 400", async () => {
  for (const [query, field] of [
    ["startDate=2026-02-30", "startDate"],
    ["startDate=yesterday", "startDate"],
    ["endDate=2026-13-01", "endDate"],
    ["startDate=2026-12-01T08:00:00", "startDate"], // no time zone
    ["startDate=2026-12-10&endDate=2026-12-09", "endDate"],
  ]) {
    calls = [];
    badRequest(await get(`/api/sales?${query}`), field);
    assert.deepEqual(calls, [], query);
  }
  // The same day as start and end is one whole day: allowed.
  ok(await get("/api/sales?startDate=2026-12-10&endDate=2026-12-10"));
});

// ---- 8, 9, 10. product search, category, active --------------------------------------
test("search matches the product name OR the SKU, any case", async () => {
  ok(await get("/api/products?search=%20Soap%20"));
  assert.deepEqual(findManyArgs().where, {
    isActive: true,
    OR: [
      { name: { contains: "Soap", mode: "insensitive" } },
      { sku: { contains: "Soap", mode: "insensitive" } },
    ],
  });

  // % and _ are LIKE wildcards: they are escaped, so they match themselves.
  calls = [];
  ok(await get("/api/products?search=100%25_x%5C"));
  assert.deepEqual(findManyArgs().where.OR, [
    { name: { contains: "100\\%\\_x\\\\", mode: "insensitive" } },
    { sku: { contains: "100\\%\\_x\\\\", mode: "insensitive" } },
  ]);

  for (const query of ["search=", "search=%20%20", `search=${"x".repeat(101)}`]) {
    calls = [];
    badRequest(await get(`/api/products?${query}`), "search");
  }
});

test("categoryId filters by category", async () => {
  ok(await get("/api/products?categoryId=4"));
  assert.deepEqual(findManyArgs().where, { isActive: true, category_id: 4 });

  for (const value of ["0", "abc", "-2"]) {
    calls = [];
    badRequest(await get(`/api/products?categoryId=${value}`), "categoryId");
  }
});

test("isActive: active by default; retired products for ADMIN only", async () => {
  ok(await get("/api/products", "STAFF"));
  assert.equal(findManyArgs().where.isActive, true);

  calls = [];
  ok(await get("/api/products?isActive=true", "MANAGER"));
  assert.equal(findManyArgs().where.isActive, true);

  calls = [];
  ok(await get("/api/products?isActive=false", "ADMIN"));
  assert.equal(findManyArgs().where.isActive, false);
  assert.equal(countArgs().where.isActive, false);

  for (const role of ["MANAGER", "STAFF"]) {
    calls = [];
    const res = await get("/api/products?isActive=false", role);
    assert.equal(res.status, 403, role);
    assert.equal(res.body.error.code, "FORBIDDEN");
    assert.deepEqual(calls, [], `${role}: nothing read`);
  }

  for (const value of ["yes", "1", "TRUE", ""]) {
    badRequest(await get(`/api/products?isActive=${value}`), "isActive");
  }
});

// ---- 11 & 12. combined filters, and total ---------------------------------------------
test("filters, sorting and pagination together; total counts the same filtered rows", async () => {
  totals.product = 42;
  const body = ok(
    await get(
      "/api/products?search=cola&categoryId=3&isActive=false&sort=selling_price&order=desc&page=2&limit=15",
    ),
  );

  const where = {
    isActive: false,
    category_id: 3,
    OR: [
      { name: { contains: "cola", mode: "insensitive" } },
      { sku: { contains: "cola", mode: "insensitive" } },
    ],
  };
  assert.deepEqual(findManyArgs(), {
    where,
    orderBy: [{ selling_price: "desc" }, { id: "desc" }],
    skip: 15,
    take: 15,
  });
  // The count gets the SAME filters (and no paging), so total is the
  // number of matching rows before pagination.
  assert.deepEqual(countArgs(), { where });
  assert.deepEqual(body.meta, { page: 2, limit: 15, total: 42 });
});

test("date range with sorting and paging on expenses", async () => {
  totals.expense = 7;
  const body = ok(
    await get("/api/expenses?startDate=2026-11-01&endDate=2026-11-30&sort=amount&order=desc&page=1&limit=5"),
  );
  const args = findManyArgs();
  assert.deepEqual(args.where, {
    expenseDate: { gte: kigaliDay("2026-11-01"), lt: nextKigaliDay("2026-11-30") },
  });
  assert.deepEqual(args.orderBy, [{ amount: "desc" }, { id: "desc" }]);
  assert.equal(args.take, 5);
  assert.deepEqual(countArgs(), { where: args.where });
  assert.deepEqual(body.meta, { page: 1, limit: 5, total: 7 });
});

test("lists keep their includes and never return password hashes", async () => {
  ok(await get("/api/sales"));
  assert.ok(findManyArgs().include, "sales still include their items and user");

  calls = [];
  ok(await get("/api/users"));
  const { select } = findManyArgs();
  assert.ok(select, "users are listed with a select");
  assert.equal(select.password, undefined);
});

// ---- 13. authorization unchanged ------------------------------------------------------
test("authorization is unchanged: no token 401, wrong role 403, nothing read", async () => {
  for (const url of LISTS) {
    calls = [];
    const res = await get(`${url}?page=1&limit=10`, null);
    assert.equal(res.status, 401, url);
    assert.deepEqual(calls, [], url);
  }

  for (const [url, role] of [
    ["/api/expenses", "STAFF"],
    ["/api/users", "MANAGER"],
    ["/api/users", "STAFF"],
    ["/api/category", "STAFF"],
  ]) {
    calls = [];
    const res = await get(`${url}?page=2`, role);
    assert.equal(res.status, 403, `${url} as ${role}`);
    assert.deepEqual(calls, [], `${url} as ${role}`);
  }
});
