// Every sale, purchase and stock movement is recorded for the user who is
// LOGGED IN (req.user.id). A userId in the request body is ignored.
//
// Integration tests: real Express app over HTTP with real login tokens,
// and a fake Prisma client that records exactly what would be saved.

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { tokenFor, withSessionUsers } = require("./helpers/session");
const { signAccessToken } = require("../src/utils/jwt");

process.env.JWT_SECRET = "test-only-secret";

// Users in the fake database. The STAFF member (7) will try to pass
// themselves off as the ADMIN (1) or the MANAGER (8).
const ADMIN = { id: 1, role: "ADMIN" };
const STAFF = { id: 7, role: "STAFF" };
const MANAGER = { id: 8, role: "MANAGER" };

// ---- Fake Prisma: remembers every write -----------------------------------
let saved;

const record =
  (table) =>
  async ({ data, where }) => {
    saved.push({ table, data, where });
    return { id: 100 + saved.length, ...data };
  };

const fakeModels = {
  product: {
    findUnique: async ({ where }) => ({
      id: where.id,
      isActive: true,
      selling_price: 500,
    }),
    // Sales load every product of the sale with ONE findMany (saleService.js).
    findMany: async ({ where }) =>
      where.id.in.map((id) => ({ id, isActive: true, selling_price: 500, cost_price: null })),
  },
  inventory: {
    findUnique: async ({ where }) => ({
      productId: where.productId,
      quantity: 50,
    }),
    update: record("inventory"),
    // Sales and stock-out take stock with one conditional updateMany
    // (src/services/stockService.js); 1 row changed = there was enough.
    updateMany: async () => ({ count: 1 }),
    upsert: async ({ where }) => ({ productId: where.productId, quantity: 60 }),
  },
  inventoryMovement: {
    create: record("inventoryMovement"),
    findMany: async (args) => {
      saved.push({ table: "inventoryMovement.findMany", args });
      return [];
    },
    // Lists are paginated: the total is counted first.
    count: async () => 0,
  },
  sale: { create: record("sale") },
  saleItem: { create: record("saleItem") },
  supplier: { findUnique: async ({ where }) => ({ id: where.id }) },
  // The services' own "does this user exist" check; the auth middleware's
  // lookup is answered by the session helper (see tokenFor below).
  user: withSessionUsers({
    findUnique: async ({ where }) =>
      [1, 7, 8].includes(where.id) ? { id: where.id } : null,
  }),
  purchase: {
    create: record("purchase"),
    findUnique: async ({ where }) => ({
      id: where.id,
      supplier_id: 1,
      user_id: MANAGER.id,
    }),
    update: record("purchase.update"),
  },
  purchaseItem: { create: record("purchaseItem") },
  // Audit rows (test/auditLogs.test.js checks their content).
  auditLog: { create: async ({ data }) => data },
  // Row lock before an audited update (src/services/recordLocks.js).
  $queryRaw: async (_sql, id) => [{ id }],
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
const inventoryService = require("../src/services/inventoryService");
const purchaseService = require("../src/services/purchaseService");
const saleService = require("../src/services/saleService");

let server;
let baseUrl;

before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

beforeEach(() => {
  saved = [];
});

const as = (user) => ({
  post: (url, body) => send("POST", url, user, body),
  put: (url, body) => send("PUT", url, user, body),
  get: (url) => send("GET", url, user),
});

// A user given as { token } is used as is (e.g. a user not in the database).
const send = async (method, url, user, body) => {
  const token = user.token ?? tokenFor(user.role, { id: user.id });
  const res = await fetch(baseUrl + url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

const writesTo = (table) =>
  saved.filter((w) => w.table === table).map((w) => w.data);

// ---- Sales ------------------------------------------------------------------------
test("a STAFF user posting another user's id still records their own id (sale)", async () => {
  const res = await as(STAFF).post("/api/sales", {
    userId: ADMIN.id, // trying to record the sale as the admin
    user_id: ADMIN.id,
    items: [{ productId: 3, quantity: 2 }],
  });

  assert.equal(res.status, 201);
  assert.equal(writesTo("sale")[0].user_id, STAFF.id);
  assert.equal(res.body.data.user_id, STAFF.id);
});

test("the stock movement a sale creates is recorded for the seller", async () => {
  await as(STAFF).post("/api/sales", {
    userId: ADMIN.id,
    items: [{ productId: 3, quantity: 1 }],
  });

  const [movement] = writesTo("inventoryMovement");
  assert.equal(movement.type, "OUT");
  assert.equal(movement.userId, STAFF.id);
});

// ---- Purchases --------------------------------------------------------------------
test("a MANAGER posting another user's id still records their own id (purchase)", async () => {
  const res = await as(MANAGER).post("/api/purchase", {
    supplierId: 2,
    userId: ADMIN.id, // trying to record the purchase as the admin
    items: [{ productId: 3, quantity: 4, unitCost: 100 }],
  });

  assert.equal(res.status, 201);
  assert.equal(writesTo("purchase")[0].user_id, MANAGER.id);
});

test("the stock movement a purchase creates is recorded for the buyer", async () => {
  await as(MANAGER).post("/api/purchase", {
    supplierId: 2,
    userId: ADMIN.id,
    items: [{ productId: 3, quantity: 4, unitCost: 100 }],
  });

  const [movement] = writesTo("inventoryMovement");
  assert.equal(movement.type, "IN");
  assert.equal(movement.userId, MANAGER.id);
});

test("a purchase no longer needs a userId in the body", async () => {
  const res = await as(MANAGER).post("/api/purchase", {
    supplierId: 2,
    items: [{ productId: 3, quantity: 1, unitCost: 100 }],
  });

  assert.equal(res.status, 201);
  assert.equal(writesTo("purchase")[0].user_id, MANAGER.id);
});

test("PUT /api/purchase/:id cannot re-assign who made the purchase", async () => {
  const res = await as(ADMIN).put("/api/purchase/5", {
    supplierId: 3,
    userId: STAFF.id,
  });

  assert.equal(res.status, 200);
  const [update] = writesTo("purchase.update");
  assert.deepEqual(update, { supplier_id: 3 }); // no user_id at all
});

test("STAFF still cannot record purchases (403)", async () => {
  const res = await as(STAFF).post("/api/purchase", {
    supplierId: 2,
    items: [{ productId: 3, quantity: 1, unitCost: 100 }],
  });

  assert.equal(res.status, 403);
  assert.equal(saved.length, 0);
});

// ---- Manual stock movements -------------------------------------------------------
test("stock-in records the logged-in user, ignoring a userId in the body", async () => {
  const res = await as(MANAGER).post("/api/inventory/stock-in", {
    productId: 3,
    quantity: 10,
    userId: ADMIN.id,
  });

  assert.equal(res.status, 201);
  assert.equal(writesTo("inventoryMovement")[0].userId, MANAGER.id);
  assert.equal(res.body.data.movement.userId, MANAGER.id);
});

test("stock-out records the logged-in user, ignoring a userId in the body", async () => {
  const res = await as(MANAGER).post("/api/inventory/stock-out", {
    productId: 3,
    quantity: 2,
    userId: ADMIN.id,
  });

  assert.equal(res.status, 200);
  assert.equal(writesTo("inventoryMovement")[0].userId, MANAGER.id);
});

test("movement history shows who moved the stock (id and name only)", async () => {
  await as(STAFF).get("/api/inventory/movements");
  await as(STAFF).get("/api/inventory/movements/product/3");

  const queries = saved.filter((w) => w.table === "inventoryMovement.findMany");
  assert.equal(queries.length, 2);
  for (const { args } of queries) {
    assert.deepEqual(args.include.user, { select: { id: true, name: true } });
  }
});

// ---- Services refuse to record without a logged-in user --------------------------
test("services refuse to record anything without a user id (401)", async () => {
  const unauthorized = (error) => error.statusCode === 401;

  await assert.rejects(
    inventoryService.stockIn({ productId: 3, quantity: 1 }),
    unauthorized,
  );
  await assert.rejects(
    inventoryService.stockOut({ productId: 3, quantity: 1 }),
    unauthorized,
  );
  await assert.rejects(
    purchaseService.createPurchase({
      supplierId: 2,
      items: [{ productId: 3, quantity: 1, unitCost: 1 }],
    }),
    unauthorized,
  );
  await assert.rejects(
    saleService.createSale({ items: [{ productId: 3, quantity: 1 }] }),
    unauthorized,
  );
  assert.equal(saved.length, 0);
});

test("a token for a user that no longer exists cannot record a purchase (401)", async () => {
  // Signed for user 99, who is not in the database.
  const ghost = { token: signAccessToken({ id: 99, tokenVersion: 0, businessId: 1 }) };
  const res = await as(ghost).post("/api/purchase", {
    supplierId: 2,
    items: [{ productId: 3, quantity: 1, unitCost: 100 }],
  });

  assert.equal(res.status, 401);
  assert.match(res.body.error.message, /no longer exists/);
  assert.equal(writesTo("purchase").length, 0);
});
