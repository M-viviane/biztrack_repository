// Business data isolation on REAL PostgreSQL, through the real app (HTTP,
// auth middleware, validators, services, the business-scope extension,
// composite foreign keys). docs/adr/0005-business-data-isolation.md
//
// Two new businesses, A and B, each with an ADMIN. B records data of every
// kind through the API; A then tries to read, change, delete, void, return,
// link to and report on B's records by id. Every attempt must behave exactly
// like an id that does not exist (404, or the same answer as a missing id),
// and B's rows must be unchanged afterwards.
//
// Runs only when SEED_TEST_DATABASE_URL is set, and only on a database whose
// name ends with _test. The database must already be migrated
// (npm run db:migrate). It only adds rows (new businesses with a random tag).
//
//   SEED_TEST_DATABASE_URL=postgresql://USER:PASSWORD@localhost:5432/biztrack_seed_test \
//     node --test test/tenancy.db.test.js

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
  checkTestDatabaseUrl,
  assertConnectedDatabase,
  prismaCurrentDatabase,
} = require("../scripts/testDatabaseGuard");

const url = process.env.SEED_TEST_DATABASE_URL;

// Refuses (throws) before anything connects unless the name is a BizTrack
// test database and not the .env database. scripts/testDatabaseGuard.js
const expectedDatabase = url ? checkTestDatabaseUrl(url) : null;

const skip = url ? false : "SEED_TEST_DATABASE_URL is not set";

if (url) {
  // Set before the app is loaded: src/config/prisma.js reads DATABASE_URL
  // once, and dotenv never overrides a variable that is already set, so
  // the app can only reach the _test database.
  process.env.DATABASE_URL = url;
  process.env.JWT_SECRET ||= crypto.randomBytes(32).toString("hex");
  process.env.API_RATE_LIMIT_MAX = "1000000";
  process.env.NODE_ENV = "test";
}

const TAG = crypto.randomBytes(4).toString("hex").toUpperCase();
const PASSWORD = `pw-${crypto.randomBytes(12).toString("base64url")}`;
const NEW_PASSWORD = `pw2-${crypto.randomBytes(12).toString("base64url")}`;
const MISSING_ID = 2_000_000_000;

let app;
let prisma;
let tenancy;
let server;
let baseUrl;

// What setup creates (ids).
const A = {};
const B = {};

// ---- HTTP helpers ------------------------------------------------------------

const send = async (method, path, { token, body } = {}) => {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(baseUrl + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

const as = (who) => ({
  get: (path) => send("GET", path, { token: who.token }),
  post: (path, body) => send("POST", path, { token: who.token, body }),
  put: (path, body) => send("PUT", path, { token: who.token, body }),
  patch: (path, body) => send("PATCH", path, { token: who.token, body }),
  delete: (path) => send("DELETE", path, { token: who.token }),
});

const ok = (res, what) => {
  assert.ok(
    res.status >= 200 && res.status < 300,
    `${what}: ${res.status} ${JSON.stringify(res.body)}`,
  );
  return res.body.data;
};

// The list in a response: data itself, or the first array inside data.
const rows = (res) => {
  const { data } = res.body;
  if (Array.isArray(data)) return data;
  const list = Object.values(data ?? {}).find(Array.isArray);
  assert.ok(list, `a list in ${JSON.stringify(res.body).slice(0, 200)}`);
  return list;
};

// Runs work() for every item with at most `limit` in flight (Windows runs
// out of sockets with hundreds of simultaneous connections).
const pool = async (items, limit, work) => {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: limit }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
};

// ---- setup ---------------------------------------------------------------------

const login = async (email, password) => {
  const res = await send("POST", "/api/auth/login", { body: { email, password } });
  return ok(res, `login ${email}`);
};

// Business A: created directly (system mode), admin with a chosen password.
const createBusinessA = async () => {
  const { hashPassword } = require("../src/utils/password");
  const business = await prisma.business.create({ data: { name: `Tenancy A ${TAG}` } });
  const adminRole = await prisma.role.findUnique({ where: { name: "ADMIN" } });
  const email = `tenancy-a-${TAG.toLowerCase()}@example.com`;
  await tenancy.runWithBusiness(business.id, async () =>
    prisma.user.create({
      data: {
        name: "Admin A",
        email,
        password: await hashPassword(PASSWORD),
        role_id: adminRole.id,
        mustChangePassword: false,
      },
    }),
  );
  return { businessId: business.id, email };
};

// Business B: created with the real CLI code (npm run business:create), so
// its admin must change the password first, like a real new business.
const createBusinessB = async () => {
  const { createBusiness } = require("../scripts/create-business");
  const email = `tenancy-b-${TAG.toLowerCase()}@example.com`;
  const result = await createBusiness(prisma, {
    BUSINESS_NAME: `Tenancy B ${TAG}`,
    BUSINESS_ADMIN_EMAIL: email,
    BUSINESS_ADMIN_PASSWORD: PASSWORD,
  });
  return { businessId: result.businessId, email };
};

// One business's records, created through the API.
const recordEverything = async (who, label) => {
  const api = as(who);
  who.categoryId = ok(await api.post("/api/category", { name: `Drinks ${TAG}` }), `${label} category`).id;
  who.supplierId = ok(
    await api.post("/api/suppliers", { name: `Supplier ${label} ${TAG}` }),
    `${label} supplier`,
  ).id;
  who.productId = ok(
    await api.post("/api/products", {
      name: `Sample ${label}`,
      sku: "SAM001", // the same SKU in both businesses
      cost_price: "100.00",
      selling_price: "150.00",
      category_id: who.categoryId,
    }),
    `${label} product`,
  ).id;
  ok(
    await api.post("/api/inventory/stock-in", { productId: who.productId, quantity: 40 }),
    `${label} stock-in`,
  );
  who.purchaseId = ok(
    await api.post("/api/purchase", {
      supplierId: who.supplierId,
      items: [{ productId: who.productId, quantity: 5, unitCost: "100.00" }],
    }),
    `${label} purchase`,
  ).id;
  who.saleId = ok(
    await api.post("/api/sales", { items: [{ productId: who.productId, quantity: 2 }] }),
    `${label} sale`,
  ).id;
  who.expenseId = ok(
    await api.post("/api/expenses", { title: `Rent ${label}`, category: "RENT", amount: "5000.00" }),
    `${label} expense`,
  ).id;
  who.staffId = ok(
    await api.post("/api/users", {
      name: `Staff ${label}`,
      email: `tenancy-staff-${label.toLowerCase()}-${TAG.toLowerCase()}@example.com`,
      role: "STAFF",
    }),
    `${label} staff user`,
  ).user.id; // { user, temporaryPassword }

  // Child-row ids, read inside the business itself.
  await tenancy.runWithBusiness(who.businessId, async () => {
    who.saleItemId = (await prisma.saleItem.findFirst({ where: { sale_id: who.saleId } })).id;
    who.purchaseItemId = (
      await prisma.purchaseItem.findFirst({ where: { purchase_id: who.purchaseId } })
    ).id;
    who.inventoryId = (await prisma.inventory.findFirst({ where: { productId: who.productId } })).id;
  });
};

before(async () => {
  if (skip) return;
  app = require("../src/app");
  prisma = require("../src/config/prisma");
  tenancy = require("../src/config/tenantContext");
  const { seed } = require("../prisma/seed");

  // Before anything is written: the app's own client must be on the test
  // database (not a .env fallback). If not, every test fails, nothing written.
  await assertConnectedDatabase(prismaCurrentDatabase(prisma), expectedDatabase);

  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Roles only (no business, no admin): safe next to other seed runs.
  await seed(prisma, { NODE_ENV: "test" }, () => {});

  Object.assign(A, await createBusinessA());
  Object.assign(B, await createBusinessB());

  A.token = (await login(A.email, PASSWORD)).accessToken;

  // B's admin has a temporary password: everything else is refused until
  // it is changed.
  const first = await login(B.email, PASSWORD);
  assert.equal(first.user.mustChangePassword, true);
  const blocked = await send("GET", "/api/products", { token: first.accessToken });
  assert.equal(blocked.status, 403);
  ok(
    await send("POST", "/api/auth/change-password", {
      token: first.accessToken,
      body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
    }),
    "B changes the temporary password",
  );
  const second = await login(B.email, NEW_PASSWORD);
  B.token = second.accessToken;
  B.refreshToken = second.refreshToken;

  await recordEverything(B, "B");
  await recordEverything(A, "A");
});

after(async () => {
  if (skip) return;
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

// Everything of B's, read inside B, to prove nothing changed.
const snapshotB = () =>
  tenancy.runWithBusiness(B.businessId, async () => ({
    category: await prisma.category.findUnique({ where: { id: B.categoryId } }),
    supplier: await prisma.supplier.findUnique({ where: { id: B.supplierId } }),
    product: await prisma.product.findUnique({ where: { id: B.productId } }),
    inventory: await prisma.inventory.findMany({ orderBy: { id: "asc" } }),
    movements: await prisma.inventoryMovement.count(),
    purchase: await prisma.purchase.findUnique({ where: { id: B.purchaseId }, include: { purchase_items: true } }),
    sale: await prisma.sale.findUnique({ where: { id: B.saleId }, include: { sale_items: true } }),
    returns: await prisma.saleReturn.count(),
    expense: await prisma.expense.findUnique({ where: { id: B.expenseId } }),
    users: await prisma.user.findMany({ orderBy: { id: "asc" } }),
  }));

// ---- by id: B's records look exactly like missing ones --------------------------

// [method, path with :id, body] — every route that takes a record id.
const ID_ROUTES = (b) => [
  ["get", `/api/products/${b.productId}`],
  ["put", `/api/products/${b.productId}`, { name: "taken over" }],
  ["delete", `/api/products/${b.productId}`],
  ["patch", `/api/products/${b.productId}/restore`],
  ["get", `/api/category/${b.categoryId}`],
  ["put", `/api/category/${b.categoryId}`, { name: "taken over" }],
  ["delete", `/api/category/${b.categoryId}`],
  ["get", `/api/expenses/${b.expenseId}`],
  ["put", `/api/expenses/${b.expenseId}`, { title: "taken over" }],
  ["delete", `/api/expenses/${b.expenseId}`],
  ["get", `/api/inventory/product/${b.productId}`],
  ["get", `/api/inventory/movements/product/${b.productId}`],
  ["get", `/api/purchase/${b.purchaseId}`],
  ["put", `/api/purchase/${b.purchaseId}`, { supplierId: A.supplierId }],
  ["post", `/api/purchase/${b.purchaseId}/void`, { reason: "taken over" }],
  ["delete", `/api/purchase/${b.purchaseId}`],
  ["get", `/api/sales/${b.saleId}`],
  ["post", `/api/sales/${b.saleId}/void`, { reason: "taken over" }],
  ["post", `/api/sales/${b.saleId}/returns`, { reason: "taken over", items: [{ saleItemId: b.saleItemId, quantity: 1 }] }],
  ["delete", `/api/sales/${b.saleId}`],
  ["get", `/api/suppliers/${b.supplierId}`],
  ["get", `/api/users/${b.staffId}`],
  ["patch", `/api/users/${b.staffId}/role`, { role: "MANAGER" }],
  ["patch", `/api/users/${b.staffId}/deactivate`],
  ["patch", `/api/users/${b.staffId}/activate`],
  ["post", `/api/users/${b.staffId}/reset-password`],
  ["get", `/api/audit-logs/${b.productId}`],
];

// The same route with every id replaced by one that exists nowhere.
const missingIds = {
  productId: MISSING_ID,
  categoryId: MISSING_ID,
  expenseId: MISSING_ID,
  purchaseId: MISSING_ID,
  saleId: MISSING_ID,
  saleItemId: MISSING_ID,
  supplierId: MISSING_ID,
  staffId: MISSING_ID,
};

test("every id route: B's record answers like a missing one (404), and B is unchanged", { skip }, async () => {
  const before = await snapshotB();
  const routesB = ID_ROUTES(B);
  const routesMissing = ID_ROUTES(missingIds);
  assert.equal(routesB.length, 27);

  for (const [index, [method, path, body]] of routesB.entries()) {
    const forB = await as(A)[method](path, body);
    const [, missingPath, missingBody] = routesMissing[index];
    const forMissing = await as(A)[method](missingPath, missingBody);

    assert.equal(forB.status, forMissing.status, `${method} ${path}: same status as a missing id`);
    assert.equal(
      forB.body?.error?.code,
      forMissing.body?.error?.code,
      `${method} ${path}: same error code as a missing id`,
    );
    assert.ok(
      forB.status === 404 || forB.status === 405,
      `${method} ${path}: ${forB.status} ${JSON.stringify(forB.body)}`,
    );
    // Nothing of B's is ever sent back.
    assert.ok(!JSON.stringify(forB.body).includes(`Sample B`), `${method} ${path} leaked`);
  }

  assert.deepEqual(await snapshotB(), before, "B's records are unchanged");
});

test("B's own requests to the same routes still work (the 404s are not a broken route)", { skip }, async () => {
  ok(await as(B).get(`/api/products/${B.productId}`), "B reads its product");
  ok(await as(B).get(`/api/sales/${B.saleId}`), "B reads its sale");
  ok(await as(B).get(`/api/purchase/${B.purchaseId}`), "B reads its purchase");
  ok(await as(B).get(`/api/expenses/${B.expenseId}`), "B reads its expense");
  ok(await as(B).get(`/api/category/${B.categoryId}`), "B reads its category");
  ok(await as(B).get(`/api/suppliers/${B.supplierId}`), "B reads its supplier");
  ok(await as(B).get(`/api/users/${B.staffId}`), "B reads its user");
  ok(await as(B).get(`/api/inventory/product/${B.productId}`), "B reads its stock");
});

// ---- B's ids inside A's requests -------------------------------------------------

test("A cannot link its records to B's (body ids): refused, nothing written anywhere", { skip }, async () => {
  const beforeB = await snapshotB();
  const countA = () =>
    tenancy.runWithBusiness(A.businessId, async () => ({
      products: await prisma.product.count(),
      purchases: await prisma.purchase.count(),
      sales: await prisma.sale.count(),
      returns: await prisma.saleReturn.count(),
      movements: await prisma.inventoryMovement.count(),
      product: await prisma.product.findUnique({ where: { id: A.productId } }),
      purchase: await prisma.purchase.findUnique({ where: { id: A.purchaseId } }),
    }));
  const beforeA = await countA();

  // b = whose ids are used: B's, or ids that do not exist at all.
  const attempts = (b) => [
    ["post", "/api/products", { name: "x", sku: `X-${TAG}`, cost_price: "1.00", selling_price: "2.00", category_id: b.categoryId }],
    ["put", `/api/products/${A.productId}`, { category_id: b.categoryId }],
    ["post", "/api/purchase", { supplierId: b.supplierId, items: [{ productId: A.productId, quantity: 1, unitCost: "1.00" }] }],
    ["post", "/api/purchase", { supplierId: A.supplierId, items: [{ productId: b.productId, quantity: 1, unitCost: "1.00" }] }],
    ["put", `/api/purchase/${A.purchaseId}`, { supplierId: b.supplierId }],
    ["post", "/api/sales", { items: [{ productId: b.productId, quantity: 1 }] }],
    ["post", "/api/sales", { items: [{ productId: A.productId, quantity: 1 }, { productId: b.productId, quantity: 1 }] }],
    ["post", `/api/sales/${A.saleId}/returns`, { reason: "x", items: [{ saleItemId: b.saleItemId, quantity: 1 }] }],
    ["post", "/api/inventory/stock-in", { productId: b.productId, quantity: 1 }],
    ["post", "/api/inventory/stock-out", { productId: b.productId, quantity: 1 }],
  ];

  const withMissing = attempts(missingIds);
  for (const [index, [method, path, body]] of attempts(B).entries()) {
    const res = await as(A)[method](path, body);
    const [, missingPath, missingBody] = withMissing[index];
    const missing = await as(A)[method](missingPath, missingBody);
    const what = `${method} ${path} ${JSON.stringify(body)}: ${res.status} ${JSON.stringify(res.body)}`;
    // Exactly like an id that does not exist: B's ids reveal nothing.
    assert.equal(res.status, missing.status, `${what} (missing id: ${missing.status})`);
    assert.equal(res.body?.error?.code, missing.body?.error?.code, what);
    assert.ok(res.status === 404 || res.status === 400, what);
  }

  assert.deepEqual(await countA(), beforeA, "nothing written in A");
  assert.deepEqual(await snapshotB(), beforeB, "nothing changed in B");
});

test("a businessId in the body or query never selects another business", { skip }, async () => {
  const created = await as(A).post("/api/products", {
    name: "Body business",
    sku: `BODY-${TAG}`,
    cost_price: "1.00",
    selling_price: "2.00",
    businessId: B.businessId,
    business_id: B.businessId,
  });
  if (created.status >= 200 && created.status < 300) {
    const owner = await tenancy.runAsSystem("test: who owns it", () =>
      prisma.product.findUnique({ where: { id: created.body.data.id }, select: { businessId: true } }),
    );
    assert.equal(owner.businessId, A.businessId, "created in the caller's business");
  } else {
    assert.equal(created.status, 400);
  }
  const inB = await tenancy.runWithBusiness(B.businessId, () =>
    prisma.product.count({ where: { sku: `BODY-${TAG}` } }),
  );
  assert.equal(inB, 0);

  const listed = await as(A).get(`/api/products?businessId=${B.businessId}`);
  assert.ok(listed.status === 200 || listed.status === 400, String(listed.status));
  if (listed.status === 200) {
    assert.ok(!rows(listed).some((p) => p.id === B.productId));
  }
  const audit = await as(A).get(`/api/audit-logs?businessId=${B.businessId}`);
  assert.equal(audit.status, 400, "the audit filter refuses unknown fields");
});

// ---- lists, reports, dashboard, audit log --------------------------------------

const LISTS = [
  ["/api/products", "productId"],
  ["/api/category", "categoryId"],
  ["/api/suppliers", "supplierId"],
  ["/api/purchase", "purchaseId"],
  ["/api/sales", "saleId"],
  ["/api/expenses", "expenseId"],
  ["/api/users", "staffId"],
  ["/api/inventory", "inventoryId"],
];

test("every list shows only the caller's business", { skip }, async () => {
  for (const [path, key] of LISTS) {
    const listA = rows(await as(A).get(path));
    const listB = rows(await as(B).get(path));
    const ids = (list) => list.map((r) => r.id);
    assert.ok(ids(listA).includes(A[key]), `${path}: A sees its own`);
    assert.ok(!ids(listA).includes(B[key]), `${path}: A does not see B's`);
    assert.ok(ids(listB).includes(B[key]), `${path}: B sees its own`);
    assert.ok(!ids(listB).includes(A[key]), `${path}: B does not see A's`);
  }

  // Stock movements: A's list holds only A's products.
  const moves = rows(await as(A).get("/api/inventory/movements"));
  assert.ok(moves.length > 0);
  for (const m of moves) {
    assert.notEqual(m.productId ?? m.product_id ?? m.product?.id, B.productId);
  }
});

test("the audit log shows only the caller's business, even when filtered by B's ids", { skip }, async () => {
  const all = rows(await as(A).get("/api/audit-logs?pageSize=100"));
  assert.ok(all.length > 0, "A has audit rows of its own");
  const bUserIds = new Set(
    (await tenancy.runWithBusiness(B.businessId, () => prisma.user.findMany({ select: { id: true } }))).map(
      (u) => u.id,
    ),
  );
  for (const row of all) {
    const actor = row.actorId ?? row.actor_id ?? row.actor?.id ?? row.userId ?? row.user_id;
    assert.ok(!bUserIds.has(actor), `audit row ${row.id} was made by a user of B`);
  }

  const byActor = await as(A).get(`/api/audit-logs?actorId=${[...bUserIds][0]}`);
  assert.equal(byActor.status, 200);
  assert.deepEqual(rows(byActor), []);
  const byEntity = await as(A).get(`/api/audit-logs?entity=PRODUCT&entityId=${B.productId}`);
  if (byEntity.status === 200) assert.deepEqual(rows(byEntity), []);
});

const REPORTS = [
  "/api/reports/sales-summary",
  "/api/reports/expense-summary",
  "/api/reports/revenue",
  "/api/reports/profit",
  "/api/dashboard",
];

test("reports and the dashboard count only the caller's business", { skip }, async () => {
  const read = async (who) =>
    Object.fromEntries(
      await Promise.all(
        REPORTS.map(async (path) => [path, ok(await as(who).get(path), `${path}`)]),
      ),
    );

  const beforeA = await read(A);
  const beforeB = await read(B);

  // B sells and spends more; A's numbers must not move.
  ok(await as(B).post("/api/sales", { items: [{ productId: B.productId, quantity: 3 }] }), "B sells again");
  ok(await as(B).post("/api/expenses", { title: "More rent", category: "RENT", amount: "777.00" }), "B spends again");

  assert.deepEqual(await read(A), beforeA, "A's reports did not change");
  assert.notDeepEqual(await read(B), beforeB, "B's reports did change (the check is real)");
});

// ---- the same SKU in two businesses ------------------------------------------------

test("SKU SAM001 exists in both businesses; a second SAM001 in A is a 409", { skip }, async () => {
  const owners = await tenancy.runAsSystem("test: SAM001 owners", () =>
    prisma.product.findMany({
      where: { sku: "SAM001", businessId: { in: [A.businessId, B.businessId] } },
      select: { businessId: true },
      orderBy: { businessId: "asc" },
    }),
  );
  assert.deepEqual(
    owners.map((p) => p.businessId),
    [A.businessId, B.businessId].sort((x, y) => x - y),
  );

  const again = await as(A).post("/api/products", {
    name: "Duplicate",
    sku: "SAM001",
    cost_price: "1.00",
    selling_price: "2.00",
    category_id: A.categoryId,
  });
  assert.equal(again.status, 409, JSON.stringify(again.body));

  // Category names follow the same rule.
  const sameCategory = await as(A).post("/api/category", { name: `Drinks ${TAG}` });
  assert.equal(sameCategory.status, 409);
});

// ---- concurrency ------------------------------------------------------------------

test("300 interleaved requests of A and B never see the other business", { skip }, async () => {
  const jobs = Array.from({ length: 300 }, (_, i) => (i % 2 === 0 ? A : B));
  const results = await pool(jobs, 30, async (who) => {
    const other = who === A ? B : A;
    const [list, mine, theirs] = await Promise.all([
      as(who).get("/api/products"),
      as(who).get(`/api/products/${who.productId}`),
      as(who).get(`/api/products/${other.productId}`),
    ]);
    return { who, list, mine, theirs, other };
  });

  for (const { who, list, mine, theirs, other } of results) {
    assert.equal(list.status, 200);
    const ids = rows(list).map((p) => p.id);
    assert.ok(ids.includes(who.productId));
    assert.ok(!ids.includes(other.productId), "leak in a list");
    assert.equal(mine.status, 200);
    assert.equal(theirs.status, 404, "leak by id");
  }
});

test("concurrent writes in both businesses land in the right business", { skip }, async () => {
  const jobs = Array.from({ length: 40 }, (_, i) => ({ who: i % 2 === 0 ? A : B, i }));
  await pool(jobs, 10, async ({ who, i }) =>
    ok(
      await as(who).post("/api/expenses", {
        title: `Concurrent ${TAG} ${i}`,
        category: "OTHER",
        amount: "1.00",
      }),
      "concurrent expense",
    ),
  );
  const owners = await tenancy.runAsSystem("test: concurrent owners", () =>
    prisma.expense.findMany({
      where: { title: { startsWith: `Concurrent ${TAG} ` } },
      select: { title: true, businessId: true },
    }),
  );
  assert.equal(owners.length, 40);
  for (const { title, businessId } of owners) {
    const i = Number(title.split(" ").pop());
    assert.equal(businessId, i % 2 === 0 ? A.businessId : B.businessId, title);
  }
});

// ---- tokens and missing context -------------------------------------------------------

test("no token, a forged businessId and a token of another business are refused (401)", { skip }, async () => {
  const jwt = require("jsonwebtoken");
  const payload = (token) => jwt.decode(token);

  assert.equal((await send("GET", "/api/products")).status, 401);

  // A's own token, re-signed with B's businessId (as if the secret leaked).
  const { sub, tokenVersion } = payload(A.token);
  const forged = jwt.sign({ sub, tokenVersion, businessId: B.businessId }, process.env.JWT_SECRET, {
    algorithm: "HS256",
    expiresIn: 60,
  });
  const res = await send("GET", "/api/products", { token: forged });
  assert.equal(res.status, 401);

  // A token from before businesses existed (no businessId claim).
  const old = jwt.sign({ sub, tokenVersion }, process.env.JWT_SECRET, {
    algorithm: "HS256",
    expiresIn: 60,
  });
  assert.equal((await send("GET", "/api/products", { token: old })).status, 401);

  // The tokens issued by login and refresh carry the user's own business.
  assert.equal(payload(A.token).businessId, A.businessId);
  const refreshed = ok(
    await send("POST", "/api/auth/refresh", { body: { refreshToken: B.refreshToken } }),
    "B refreshes",
  );
  assert.equal(payload(refreshed.accessToken).businessId, B.businessId);
  B.token = refreshed.accessToken;
});

test("outside a request (no business in context) business queries and raw locks fail closed", { skip }, async () => {
  const { TenantContextError } = tenancy;
  await assert.rejects(prisma.product.findMany(), TenantContextError);
  await assert.rejects(prisma.product.count(), TenantContextError);
  await assert.rejects(prisma.expense.updateMany({ where: {}, data: { title: "x" } }), TenantContextError);
  await assert.rejects(prisma.expense.deleteMany({}), TenantContextError);

  const { lockSale } = require("../src/services/recordLocks");
  await assert.rejects(
    prisma.$transaction((tx) => lockSale(tx, B.saleId)),
    TenantContextError,
  );

  // Inside A, a raw lock of B's sale finds nothing (404), like Prisma.
  await assert.rejects(
    tenancy.runWithBusiness(A.businessId, () =>
      prisma.$transaction((tx) => lockSale(tx, B.saleId)),
    ),
    /Sale not found/,
  );

  // A query RETURNED from the callback runs in that business (Prisma queries
  // are lazy; runWithBusiness starts it inside the scope), and sees only A.
  const returned = await tenancy.runWithBusiness(A.businessId, () =>
    prisma.product.findMany({ select: { businessId: true } }),
  );
  assert.ok(returned.length > 0);
  assert.ok(returned.every((p) => p.businessId === A.businessId));

  // A query only CREATED inside a business and started after it ended has
  // no business: refused, never unscoped.
  let leaked;
  tenancy.runWithBusiness(A.businessId, () => {
    leaked = prisma.product.findMany();
  });
  await assert.rejects(leaked, TenantContextError);
});

test("the database itself refuses a cross-business link (composite foreign keys)", { skip }, async () => {
  await assert.rejects(
    tenancy.runWithBusiness(A.businessId, () =>
      prisma.product.update({ where: { id: A.productId }, data: { category_id: B.categoryId } }),
    ),
    (error) => error.code === "P2003",
  );
  await assert.rejects(
    tenancy.runWithBusiness(A.businessId, () =>
      prisma.inventoryMovement.create({
        data: { productId: B.productId, quantity: 1, type: "IN" },
      }),
    ),
    (error) => error.code === "P2003",
  );
});
