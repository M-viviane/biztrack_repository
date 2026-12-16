// Audit log: who changed what, the value before and after, and when.
//
// - every create / update / void / delete of products (and their prices),
//   users, sales, sale returns, purchases, expenses and stock adjustments
//   writes exactly ONE audit row, as the logged-in user, with the request IP
// - the row is written in the SAME transaction as the change: if it cannot
//   be saved, the change is rolled back
// - snapshots never hold passwords, hashes or tokens
// - GET /api/audit-logs is ADMIN only, filtered and paged with Zod-checked
//   query parameters; nobody can create, change or delete audit rows
//
// Goes through the real Express app over HTTP, with an in-memory fake
// Prisma client whose $transaction rolls back everything on error.

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const { tokenFor, withSessionUsers } = require("./helpers/session");

process.env.JWT_SECRET = "test-only-secret";

const { Decimal } = require("../src/utils/money");

const D = (value) => new Decimal(value);

// ---- In-memory database ----------------------------------------------------
const ADMIN_ID = 1;
const MANAGER_ID = 2;
const STAFF_ID = 3;
const SECRET_HASH = "$2b$12$this-hash-must-never-reach-the-audit-log";

let db;
let failOn; // "model.method" that throws, to test rollbacks

const COMPLETED = { status: "COMPLETED", voided_by: null, voided_at: null, void_reason: null };

const seed = () => ({
  roles: [
    { id: 1, name: "ADMIN", description: "Owner" },
    { id: 2, name: "MANAGER", description: "Manager" },
    { id: 3, name: "STAFF", description: "Staff" },
  ],
  users: [
    { id: ADMIN_ID, name: "Owner", email: "owner@test.local", role_id: 1 },
    { id: MANAGER_ID, name: "Manager", email: "manager@test.local", role_id: 2 },
    { id: STAFF_ID, name: "Clerk", email: "clerk@test.local", role_id: 3 },
    { id: 10, name: "Target", email: "target@test.local", role_id: 3 },
    { id: 11, name: "Left", email: "left@test.local", role_id: 3, isActive: false },
  ].map((u) => ({
    isActive: true,
    tokenVersion: 4,
    mustChangePassword: false,
    password: SECRET_HASH,
    created_at: new Date("2026-11-01T08:00:00Z"),
    updated_at: new Date("2026-11-01T08:00:00Z"),
    ...u,
  })),
  refreshTokens: [],
  categories: [{ id: 1, name: "Soaps", isActive: true }],
  products: [
    { id: 1, name: "Soap", sku: "SOAP-1", category_id: 1, cost_price: D("6"), selling_price: D("10"), unit: "bar", description: null, isActive: true },
    { id: 2, name: "Old soap", sku: "OLD-1", category_id: 1, cost_price: D("5"), selling_price: D("8"), unit: "bar", description: null, isActive: false },
  ],
  inventory: [{ productId: 1, quantity: 50 }],
  movements: [],
  suppliers: [{ id: 1, name: "Acme" }, { id: 2, name: "Beta" }],
  sales: [{ id: 1, user_id: STAFF_ID, total_amount: D("30"), sale_date: new Date("2026-12-01T09:00:00Z"), ...COMPLETED }],
  saleItems: [
    { id: 11, sale_id: 1, product_id: 1, quantity: 3, unit_price: D("10"), total_price: D("30"), unit_cost: D("6"), returned_quantity: 0 },
  ],
  saleReturns: [],
  saleReturnItems: [],
  purchases: [{ id: 1, supplier_id: 1, user_id: MANAGER_ID, total_amount: D("30"), purchase_date: new Date("2026-11-30T09:00:00Z"), ...COMPLETED }],
  purchaseItems: [{ id: 101, purchase_id: 1, product_id: 1, quantity: 5, unit_cost: D("6"), total_cost: D("30") }],
  expenses: [{ id: 1, title: "Rent", category: "RENT", description: null, amount: D("300"), expenseDate: new Date("2026-12-01T00:00:00Z") }],
  auditLogs: [],
});

const TABLES = {
  role: "roles",
  user: "users",
  refreshToken: "refreshTokens",
  category: "categories",
  product: "products",
  inventory: "inventory",
  inventoryMovement: "movements",
  supplier: "suppliers",
  sale: "sales",
  saleItem: "saleItems",
  saleReturn: "saleReturns",
  saleReturnItem: "saleReturnItems",
  purchase: "purchases",
  purchaseItem: "purchaseItems",
  expense: "expenses",
  auditLog: "auditLogs",
};

// Relations the services include/select: one = by a local id column,
// many = rows of the other table pointing back with fk.
const RELATIONS = {
  user: { roles: { model: "role", local: "role_id" } },
  sale: {
    sale_items: { model: "saleItem", fk: "sale_id" },
    sale_returns: { model: "saleReturn", fk: "sale_id" },
    users: { model: "user", local: "user_id" },
    voidedBy: { model: "user", local: "voided_by" },
  },
  saleItem: { product: { model: "product", local: "product_id" } },
  saleReturn: { sale_return_items: { model: "saleReturnItem", fk: "return_id" } },
  purchase: {
    purchase_items: { model: "purchaseItem", fk: "purchase_id" },
    suppliers: { model: "supplier", local: "supplier_id" },
    users: { model: "user", local: "user_id" },
    voidedBy: { model: "user", local: "voided_by" },
  },
  purchaseItem: { product: { model: "product", local: "product_id" } },
  auditLog: { actor: { model: "user", local: "actor_id" } },
};

const now = () => new Date();
const DEFAULTS = {
  user: () => ({ isActive: true, tokenVersion: 0, mustChangePassword: false, created_at: now(), updated_at: now() }),
  sale: () => ({ ...COMPLETED, sale_date: now() }),
  purchase: () => ({ ...COMPLETED, purchase_date: now() }),
  saleItem: () => ({ returned_quantity: 0 }),
  saleReturn: () => ({ created_at: now() }),
  inventoryMovement: () => ({ createdAt: now() }),
  expense: () => ({ createdAt: now(), updatedAt: now() }),
  auditLog: () => ({ before: null, after: null, ip: null, timestamp: now() }),
};

// structuredClone loses Decimal's class, so Decimals are copied by hand.
const clone = (value) => {
  if (Decimal.isDecimal(value)) return new Decimal(value);
  if (value instanceof Date) return new Date(value);
  if (Array.isArray(value)) return value.map(clone);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clone(v)]));
  }
  return value;
};

const rowsOf = (model) => db[TABLES[model]];
const nextId = (rows) => rows.reduce((max, row) => Math.max(max, row.id ?? 0), 0) + 1;
const isPlainObject = (v) =>
  v !== null && typeof v === "object" && !(v instanceof Date) && !Decimal.isDecimal(v) && !Array.isArray(v);

// Plain values and the operators the services use: gte, gt, lte, lt, in.
const matchesValue = (actual, wanted) => {
  if (!isPlainObject(wanted)) return actual === wanted;
  return Object.entries(wanted).every(([op, x]) => {
    if (op === "gte") return actual >= x;
    if (op === "gt") return actual > x;
    if (op === "lte") return actual <= x;
    if (op === "lt") return actual < x;
    if (op === "in") return x.includes(actual);
    throw new Error(`fake prisma: where operator ${op} is not implemented`);
  });
};
const matches = (row, where = {}) =>
  Object.entries(where).every(([key, wanted]) => matchesValue(row[key], wanted));

const applyData = (row, data) => {
  for (const [key, value] of Object.entries(data)) {
    if (isPlainObject(value) && "increment" in value) row[key] += value.increment;
    else if (isPlainObject(value) && "decrement" in value) row[key] -= value.decrement;
    else row[key] = value;
  }
  return row;
};

const sortRows = (rows, orderBy) => {
  const keys = (Array.isArray(orderBy) ? orderBy : [orderBy]).flatMap(Object.entries);
  return [...rows].sort((a, b) => {
    for (const [key, dir] of keys) {
      if (a[key] < b[key]) return dir === "desc" ? 1 : -1;
      if (a[key] > b[key]) return dir === "desc" ? -1 : 1;
    }
    return 0;
  });
};

// Like Prisma's select / include.
const shape = (model, row, { select, include } = {}) => {
  if (!row) return null;
  const relations = RELATIONS[model] ?? {};
  const resolve = (key, args) => {
    const rel = relations[key];
    const nested = args === true ? {} : args;
    if (rel.fk) {
      let rows = rowsOf(rel.model).filter((r) => r[rel.fk] === row.id);
      if (nested.orderBy) rows = sortRows(rows, nested.orderBy);
      return rows.map((r) => shape(rel.model, r, nested));
    }
    return shape(rel.model, rowsOf(rel.model).find((r) => r.id === row[rel.local]), nested);
  };

  if (select) {
    const out = {};
    for (const [key, wanted] of Object.entries(select)) {
      if (wanted) out[key] = relations[key] ? resolve(key, wanted) : clone(row[key]);
    }
    return out;
  }
  const out = clone(row);
  for (const [key, wanted] of Object.entries(include ?? {})) {
    if (wanted) out[key] = resolve(key, wanted);
  }
  return out;
};

const recordNotFound = () => Object.assign(new Error("Record to update not found."), { code: "P2025" });

const makeModel = (model) => ({
  findUnique: ({ where, ...args }) => shape(model, rowsOf(model).find((r) => matches(r, where)), args),
  findMany: ({ where, orderBy, skip = 0, take, ...args } = {}) => {
    let rows = rowsOf(model).filter((r) => matches(r, where));
    if (orderBy) rows = sortRows(rows, orderBy);
    rows = rows.slice(skip, take === undefined ? undefined : skip + take);
    return rows.map((r) => shape(model, r, args));
  },
  count: ({ where } = {}) => rowsOf(model).filter((r) => matches(r, where)).length,
  create: ({ data, ...args }) => {
    const fields = {};
    const nested = [];
    for (const [key, value] of Object.entries(data)) {
      const rel = RELATIONS[model]?.[key];
      if (rel && rel.fk && value.create) nested.push([rel, value.create]);
      else fields[key] = value;
    }
    const row = { ...(DEFAULTS[model]?.() ?? {}), ...fields };
    if (model !== "inventory") row.id = nextId(rowsOf(model));
    rowsOf(model).push(row);
    for (const [rel, children] of nested) {
      for (const child of children) {
        rowsOf(rel.model).push({ id: nextId(rowsOf(rel.model)), [rel.fk]: row.id, ...child });
      }
    }
    return shape(model, row, args);
  },
  update: ({ where, data, ...args }) => {
    const row = rowsOf(model).find((r) => matches(r, where));
    if (!row) throw recordNotFound();
    return shape(model, applyData(row, data), args);
  },
  updateMany: ({ where, data }) => {
    const rows = rowsOf(model).filter((r) => matches(r, where));
    rows.forEach((row) => applyData(row, data));
    return { count: rows.length };
  },
  upsert: ({ where, update, create }) => {
    const row = rowsOf(model).find((r) => matches(r, where));
    if (row) return clone(applyData(row, update));
    rowsOf(model).push({ ...create });
    return clone(create);
  },
  delete: ({ where }) => {
    const index = rowsOf(model).findIndex((r) => matches(r, where));
    if (index === -1) throw recordNotFound();
    return rowsOf(model).splice(index, 1)[0];
  },
});

const MODELS = Object.fromEntries(Object.keys(TABLES).map((name) => [name, makeModel(name)]));

const WRITES = new Set(["create", "update", "updateMany", "upsert", "delete"]);
let inTransaction = false;

// viaTx: called on the transaction client. A write on the GLOBAL client
// while a transaction is open would, in a real database, be committed on
// its own (it would not roll back with the transaction), so it is an error.
const model = (name, viaTx) =>
  new Proxy(
    {},
    {
      get: (_target, method) => async (args) => {
        const key = `${name}.${String(method)}`;
        if (!viaTx && inTransaction && WRITES.has(String(method))) {
          throw new Error(`fake prisma: ${key} was written outside the open transaction`);
        }
        if (failOn === key) throw new Error(`simulated failure in ${key}`);
        const fn = MODELS[name][method];
        if (!fn) throw new Error(`fake prisma: ${key} is not implemented`);
        return fn(args);
      },
    },
  );

// tx.$queryRaw`SELECT id FROM "users" WHERE id = ${id} FOR UPDATE`
const LOCKABLE = { sales: "sales", purchases: "purchases", product: "products", expenses: "expenses", users: "users" };

const makeClient = (viaTx) =>
  new Proxy(
    {},
    {
      get: (_target, name) => {
        if (name === "$transaction" && !viaTx) {
          return async (work) => {
            // Array form (getAuditLogs: count + page).
            if (Array.isArray(work)) return Promise.all(work);
            // Callback form: if it throws, nothing it changed is kept.
            const snapshot = clone(db);
            inTransaction = true;
            try {
              return await work(txClient);
            } catch (error) {
              db = snapshot;
              throw error;
            } finally {
              inTransaction = false;
            }
          };
        }
        if (name === "$queryRaw") {
          return async (strings, id) => {
            const sql = strings.join("?");
            assert.ok(viaTx && inTransaction, "row locks must be taken on the transaction client");
            assert.match(sql, /FOR UPDATE/);
            const table = LOCKABLE[/FROM "(\w+)"/.exec(sql)[1]];
            return db[table].some((r) => r.id === id) ? [{ id }] : [];
          };
        }
        if (typeof name !== "string" || !TABLES[name]) return undefined;
        // The auth middleware's lookup of the logged-in user (see tokenFor).
        if (name === "user") return withSessionUsers(model(name, viaTx));
        return model(name, viaTx);
      },
    },
  );

const fakePrisma = makeClient(false);
const txClient = makeClient(true);

const prismaPath = path.join(__dirname, "..", "src", "config", "prisma.js");
require.cache[prismaPath] = { id: prismaPath, filename: prismaPath, loaded: true, exports: fakePrisma };

// ---- Record where each router is mounted (as in test/authCoverage.test.js) --
const mounts = [];
const originalUse = express.application.use;
express.application.use = function (mountPath, ...handlers) {
  if (typeof mountPath === "string") {
    for (const h of handlers) {
      if (h && Array.isArray(h.stack)) mounts.push({ mountPath, router: h });
    }
  }
  return originalUse.call(this, mountPath, ...handlers);
};
const app = require("../src/app");
express.application.use = originalUse;

const auditService = require("../src/services/auditService");
const expenseService = require("../src/services/expenseService");

// ---- HTTP -------------------------------------------------------------------
let server;
let baseUrl;
const originalConsoleError = console.error;
const TOKENS = {};

before(async () => {
  console.error = () => {}; // the rollback tests log a simulated 500
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  TOKENS.ADMIN = tokenFor("ADMIN");
  TOKENS.MANAGER = tokenFor("MANAGER");
  TOKENS.STAFF = tokenFor("STAFF");
});

after(() => {
  server.close();
  console.error = originalConsoleError;
});

beforeEach(() => {
  db = seed();
  failOn = null;
});

const send = async (method, url, { role = "ADMIN", body, headers = {} } = {}) => {
  const res = await fetch(baseUrl + url, {
    method,
    headers: {
      ...(role ? { Authorization: `Bearer ${TOKENS[role]}` } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

// =============================================================================
// Every business action writes exactly one audit row
// =============================================================================

// "METHOD /full/path" -> how to call it, and what its audit row must say.
// test("every write route ...") below checks this covers every route.
const CASES = {
  "POST /api/products/": {
    send: () =>
      send("POST", "/api/products", {
        role: "MANAGER",
        // userId in the body is ignored: the actor is the logged-in user.
        body: { name: "Shampoo", sku: "SHAM-1", cost_price: "4.50", selling_price: "9.99", category_id: 1, userId: ADMIN_ID },
      }),
    actor: MANAGER_ID,
    expect: (res) => ({ action: "CREATE", entity: "PRODUCT", entity_id: res.body.data.id }),
    check: (row) => {
      assert.equal(row.before, null);
      assert.equal(row.after.name, "Shampoo");
      assert.equal(row.after.cost_price, "4.50");
      assert.equal(row.after.selling_price, "9.99");
      assert.equal(row.after.isActive, true);
    },
  },
  "PUT /api/products/:id": {
    // A price change: the name is sent but unchanged, so only the price is logged.
    send: () => send("PUT", "/api/products/1", { role: "MANAGER", body: { name: "Soap", selling_price: "12.00" } }),
    actor: MANAGER_ID,
    expect: () => ({ action: "UPDATE", entity: "PRODUCT", entity_id: 1 }),
    check: (row) => {
      assert.deepEqual(row.before, { selling_price: "10.00" });
      assert.deepEqual(row.after, { selling_price: "12.00" });
    },
  },
  "DELETE /api/products/:id": {
    send: () => send("DELETE", "/api/products/1"),
    actor: ADMIN_ID,
    expect: () => ({ action: "UPDATE", entity: "PRODUCT", entity_id: 1 }),
    check: (row) => {
      assert.deepEqual(row.before, { isActive: true });
      assert.deepEqual(row.after, { isActive: false });
    },
  },
  "PATCH /api/products/:id/restore": {
    send: () => send("PATCH", "/api/products/2/restore"),
    actor: ADMIN_ID,
    expect: () => ({ action: "UPDATE", entity: "PRODUCT", entity_id: 2 }),
    check: (row) => {
      assert.deepEqual(row.before, { isActive: false });
      assert.deepEqual(row.after, { isActive: true });
    },
  },
  "POST /api/users/": {
    send: () => send("POST", "/api/users", { body: { name: "New Clerk", email: "New@Test.local", role: "STAFF" } }),
    actor: ADMIN_ID,
    expect: (res) => ({ action: "CREATE", entity: "USER", entity_id: res.body.data.user.id }),
    check: (row, res) => {
      assert.equal(row.before, null);
      assert.deepEqual(row.after, {
        id: res.body.data.user.id,
        name: "New Clerk",
        email: "new@test.local",
        isActive: true,
        mustChangePassword: true,
        role: "STAFF",
      });
      // Neither the temporary password nor its hash is in the log.
      assert.doesNotMatch(JSON.stringify(row), new RegExp(res.body.data.temporaryPassword));
    },
  },
  "PATCH /api/users/:id/role": {
    send: () => send("PATCH", "/api/users/10/role", { body: { role: "MANAGER" } }),
    actor: ADMIN_ID,
    expect: () => ({ action: "UPDATE", entity: "USER", entity_id: 10 }),
    check: (row) => {
      assert.deepEqual(row.before, { role: "STAFF" });
      assert.deepEqual(row.after, { role: "MANAGER" });
    },
  },
  "PATCH /api/users/:id/deactivate": {
    send: () => send("PATCH", "/api/users/10/deactivate"),
    actor: ADMIN_ID,
    expect: () => ({ action: "UPDATE", entity: "USER", entity_id: 10 }),
    check: (row) => {
      assert.deepEqual(row.before, { isActive: true });
      assert.deepEqual(row.after, { isActive: false });
    },
  },
  "PATCH /api/users/:id/activate": {
    send: () => send("PATCH", "/api/users/11/activate"),
    actor: ADMIN_ID,
    expect: () => ({ action: "UPDATE", entity: "USER", entity_id: 11 }),
    check: (row) => {
      assert.deepEqual(row.before, { isActive: false });
      assert.deepEqual(row.after, { isActive: true });
    },
  },
  "POST /api/users/:id/reset-password": {
    send: () => send("POST", "/api/users/10/reset-password"),
    actor: ADMIN_ID,
    expect: () => ({ action: "UPDATE", entity: "USER", entity_id: 10 }),
    check: (row, res) => {
      assert.deepEqual(row.before, { mustChangePassword: false });
      assert.deepEqual(row.after, { mustChangePassword: true, passwordReset: true });
      assert.doesNotMatch(JSON.stringify(row), new RegExp(res.body.data.temporaryPassword));
    },
  },
  "POST /api/sales/": {
    send: () =>
      send("POST", "/api/sales", { role: "STAFF", body: { userId: ADMIN_ID, items: [{ productId: 1, quantity: 2 }] } }),
    actor: STAFF_ID,
    expect: (res) => ({ action: "CREATE", entity: "SALE", entity_id: res.body.data.id }),
    check: (row) => {
      assert.equal(row.before, null);
      assert.equal(row.after.user_id, STAFF_ID);
      assert.equal(row.after.total_amount, "20.00");
      assert.equal(row.after.status, "COMPLETED");
      assert.deepEqual(
        row.after.items.map(({ product_id, quantity, unit_price, total_price, unit_cost }) => ({
          product_id, quantity, unit_price, total_price, unit_cost,
        })),
        [{ product_id: 1, quantity: 2, unit_price: "10.00", total_price: "20.00", unit_cost: "6.00" }],
      );
    },
  },
  "POST /api/sales/:id/void": {
    send: () => send("POST", "/api/sales/1/void", { role: "MANAGER", body: { reason: "Wrong customer" } }),
    actor: MANAGER_ID,
    expect: () => ({ action: "VOID", entity: "SALE", entity_id: 1 }),
    check: (row) => {
      assert.deepEqual(row.before, { status: "COMPLETED", voided_by: null, voided_at: null, void_reason: null });
      assert.equal(row.after.status, "VOIDED");
      assert.equal(row.after.voided_by, MANAGER_ID);
      assert.equal(row.after.void_reason, "Wrong customer");
      assert.ok(!Number.isNaN(Date.parse(row.after.voided_at)));
      assert.deepEqual(row.after.restocked, [{ product_id: 1, quantity: 3 }]);
    },
  },
  "POST /api/sales/:id/returns": {
    send: () =>
      send("POST", "/api/sales/1/returns", {
        role: "MANAGER",
        body: { reason: "Damaged", items: [{ saleItemId: 11, quantity: 1 }] },
      }),
    actor: MANAGER_ID,
    expect: (res) => ({ action: "CREATE", entity: "SALE_RETURN", entity_id: res.body.data.id }),
    check: (row) => {
      assert.equal(row.before, null);
      assert.equal(row.after.sale_id, 1);
      assert.equal(row.after.reason, "Damaged");
      assert.equal(row.after.total_amount, "10.00");
      assert.deepEqual(row.after.items, [
        { sale_item_id: 11, product_id: 1, quantity: 1, unit_price: "10.00", total_price: "10.00" },
      ]);
    },
  },
  "POST /api/purchase/": {
    send: () =>
      send("POST", "/api/purchase", {
        role: "MANAGER",
        body: { supplierId: 1, items: [{ productId: 1, quantity: 4, unitCost: "5.25" }] },
      }),
    actor: MANAGER_ID,
    expect: (res) => ({ action: "CREATE", entity: "PURCHASE", entity_id: res.body.data.id }),
    check: (row) => {
      assert.equal(row.before, null);
      assert.equal(row.after.total_amount, "21.00");
      assert.equal(row.after.user_id, MANAGER_ID);
      assert.equal(row.after.items[0].unit_cost, "5.25");
      assert.equal(row.after.items[0].total_cost, "21.00");
    },
  },
  "PUT /api/purchase/:id": {
    send: () => send("PUT", "/api/purchase/1", { role: "MANAGER", body: { supplierId: 2 } }),
    actor: MANAGER_ID,
    expect: () => ({ action: "UPDATE", entity: "PURCHASE", entity_id: 1 }),
    check: (row) => {
      assert.deepEqual(row.before, { supplier_id: 1 });
      assert.deepEqual(row.after, { supplier_id: 2 });
    },
  },
  "POST /api/purchase/:id/void": {
    send: () => send("POST", "/api/purchase/1/void", { role: "MANAGER", body: { reason: "Duplicate entry" } }),
    actor: MANAGER_ID,
    expect: () => ({ action: "VOID", entity: "PURCHASE", entity_id: 1 }),
    check: (row) => {
      assert.equal(row.before.status, "COMPLETED");
      assert.equal(row.after.status, "VOIDED");
      assert.equal(row.after.void_reason, "Duplicate entry");
      assert.deepEqual(row.after.removedStock, [{ product_id: 1, quantity: 5 }]);
    },
  },
  "POST /api/expenses/": {
    send: () =>
      send("POST", "/api/expenses", { role: "MANAGER", body: { title: "Fuel", category: "TRANSPORT", amount: "45.50" } }),
    actor: MANAGER_ID,
    expect: (res) => ({ action: "CREATE", entity: "EXPENSE", entity_id: res.body.data.id }),
    check: (row) => {
      assert.equal(row.before, null);
      assert.equal(row.after.title, "Fuel");
      assert.equal(row.after.amount, "45.50");
    },
  },
  "PUT /api/expenses/:id": {
    send: () => send("PUT", "/api/expenses/1", { role: "MANAGER", body: { title: "Rent", amount: "350.00" } }),
    actor: MANAGER_ID,
    expect: () => ({ action: "UPDATE", entity: "EXPENSE", entity_id: 1 }),
    check: (row) => {
      assert.deepEqual(row.before, { amount: "300.00" });
      assert.deepEqual(row.after, { amount: "350.00" });
    },
  },
  "DELETE /api/expenses/:id": {
    send: () => send("DELETE", "/api/expenses/1"),
    actor: ADMIN_ID,
    expect: () => ({ action: "DELETE", entity: "EXPENSE", entity_id: 1 }),
    check: (row) => {
      // The row is gone, but the log keeps what it was.
      assert.equal(db.expenses.length, 0);
      assert.deepEqual(row.before, {
        id: 1,
        title: "Rent",
        category: "RENT",
        description: null,
        amount: "300.00",
        expenseDate: "2026-12-01T00:00:00.000Z",
      });
      assert.equal(row.after, null);
    },
  },
  "POST /api/inventory/stock-in": {
    send: () =>
      send("POST", "/api/inventory/stock-in", { role: "MANAGER", body: { productId: 1, quantity: 5, reference: "Recount" } }),
    actor: MANAGER_ID,
    expect: () => ({ action: "UPDATE", entity: "INVENTORY", entity_id: 1 }),
    check: (row) => {
      assert.deepEqual(row.before, { quantity: 50 });
      assert.equal(row.after.quantity, 55);
      assert.deepEqual(
        { type: row.after.movement.type, quantity: row.after.movement.quantity, reference: row.after.movement.reference },
        { type: "IN", quantity: 5, reference: "Recount" },
      );
    },
  },
  "POST /api/inventory/stock-out": {
    send: () => send("POST", "/api/inventory/stock-out", { role: "MANAGER", body: { productId: 1, quantity: 2 } }),
    actor: MANAGER_ID,
    expect: () => ({ action: "UPDATE", entity: "INVENTORY", entity_id: 1 }),
    check: (row) => {
      assert.deepEqual(row.before, { quantity: 50 });
      assert.equal(row.after.quantity, 48);
      assert.equal(row.after.movement.type, "OUT");
      assert.equal(row.after.movement.quantity, 2);
    },
  },
};

for (const [route, c] of Object.entries(CASES)) {
  test(`${route} writes one audit row: who, what, before, after, ip, when`, async () => {
    const started = Date.now();
    const res = await c.send();
    assert.ok(res.status === 200 || res.status === 201, `${route} -> ${res.status} ${JSON.stringify(res.body)}`);

    assert.equal(db.auditLogs.length, 1, "exactly one audit row per action");
    const [row] = db.auditLogs;
    assert.deepEqual(
      { action: row.action, entity: row.entity, entity_id: row.entity_id },
      c.expect(res),
    );
    assert.equal(row.actor_id, c.actor, "the logged-in user, never one from the body");
    assert.equal(row.ip, "127.0.0.1");
    assert.ok(row.timestamp.getTime() >= started);
    c.check(row, res);

    // Never a password, hash or token, at any depth.
    const stored = JSON.stringify(row);
    assert.doesNotMatch(stored, /password"|tokenVersion|token_hash|refreshToken|accessToken/);
    assert.ok(!stored.includes(SECRET_HASH));
  });
}

// Write routes that are deliberately NOT audited, and why.
const NOT_AUDITED = [
  [/^\w+ \/api\/auth\//, "login, refresh, logout and password changes (out of scope)"],
  [/^\w+ \/api\/category/, "categories (out of scope)"],
  [/^\w+ \/api\/suppliers/, "suppliers (out of scope)"],
  [/^\w+ \/api\/audit-logs/, "read-only: always 405"],
  [/^DELETE \/api\/(sales|purchase)\/:id$/, "always 405: void instead"],
];

test("every write route is audited, except the ones listed on purpose", () => {
  const writes = [];
  const add = (prefix, route) => {
    for (const method of Object.keys(route.methods)) {
      if (["post", "put", "patch", "delete"].includes(method)) {
        writes.push(`${method.toUpperCase()} ${prefix}${route.path}`);
      }
    }
  };
  for (const layer of app.router.stack) if (layer.route) add("", layer.route);
  for (const { mountPath, router } of mounts) {
    for (const layer of router.stack) if (layer.route) add(mountPath, layer.route);
  }

  const audited = writes.filter((key) => !NOT_AUDITED.some(([pattern]) => pattern.test(key)));
  // A new write route must get a case in CASES (or a reason above).
  assert.deepEqual([...new Set(audited)].sort(), Object.keys(CASES).sort());
});

test("an X-Forwarded-For header cannot fake the IP (TRUST_PROXY is off)", async () => {
  const res = await send("POST", "/api/inventory/stock-in", {
    role: "MANAGER",
    body: { productId: 1, quantity: 1 },
    headers: { "X-Forwarded-For": "6.6.6.6" },
  });
  assert.equal(res.status, 201);
  assert.equal(db.auditLogs[0].ip, "127.0.0.1");
});

test("a refused action (4xx) writes no audit row", async () => {
  const cases = [
    () => send("PUT", "/api/products/2", { role: "MANAGER", body: { name: "x" } }), // retired: 409
    () => send("POST", "/api/sales/1/void", { role: "STAFF", body: { reason: "x" } }), // 403
    () => send("POST", "/api/sales", { role: "STAFF", body: { items: [{ productId: 1, quantity: 999 }] } }), // stock: 409
    () => send("PATCH", "/api/users/1/role", { body: { role: "STAFF" } }), // own role: 409
    () => send("DELETE", "/api/expenses/99"), // 404
  ];
  for (const run of cases) {
    const res = await run();
    assert.ok(res.status >= 400 && res.status < 500, JSON.stringify(res.body));
  }
  assert.equal(db.auditLogs.length, 0);
});

test("a product update that changes nothing is not a write and is not logged", async () => {
  const res = await send("PUT", "/api/products/1", { role: "MANAGER", body: {} });
  assert.equal(res.status, 200);
  assert.equal(db.auditLogs.length, 0);
});

// An update that succeeds but changes no value writes no audit row.
const NO_OPS = [
  ["an expense update with the same values", () =>
    send("PUT", "/api/expenses/1", { role: "MANAGER", body: { title: "Rent", amount: "300.00", category: "RENT" } })],
  ["an expense update with an empty body", () => send("PUT", "/api/expenses/1", { role: "MANAGER", body: {} })],
  ["re-activating an active user", () => send("PATCH", "/api/users/10/activate")],
  ["giving a user the role they already have", () => send("PATCH", "/api/users/10/role", { body: { role: "STAFF" } })],
  ["giving a purchase its current supplier", () =>
    send("PUT", "/api/purchase/1", { role: "MANAGER", body: { supplierId: 1 } })],
  ["a product update with the same values (10 and 10.00 are the same price)", () =>
    send("PUT", "/api/products/1", { role: "MANAGER", body: { name: "Soap", selling_price: "10.00" } })],
];

for (const [what, run] of NO_OPS) {
  test(`no audit row for ${what}`, async () => {
    const res = await run();
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(db.auditLogs.length, 0);
  });
}

test("a no-op update leaves the record as it was", async () => {
  await send("PATCH", "/api/users/10/role", { body: { role: "STAFF" } });
  await send("PATCH", "/api/users/10/activate");
  await send("PUT", "/api/purchase/1", { role: "MANAGER", body: { supplierId: 1 } });
  await send("PUT", "/api/expenses/1", { role: "MANAGER", body: { amount: "300" } });

  const target = db.users.find((u) => u.id === 10);
  assert.deepEqual({ role_id: target.role_id, isActive: target.isActive }, { role_id: 3, isActive: true });
  assert.equal(db.purchases[0].supplier_id, 1);
  assert.equal(db.expenses[0].amount.toFixed(2), "300.00");
  assert.equal(db.auditLogs.length, 0);
});

test("when only some fields sent really change, one row holds exactly those fields", async () => {
  const res = await send("PUT", "/api/expenses/1", {
    role: "MANAGER",
    body: { title: "Rent", category: "RENT", description: "December" },
  });
  assert.equal(res.status, 200);
  assert.equal(db.auditLogs.length, 1);
  assert.deepEqual(db.auditLogs[0].before, { description: null });
  assert.deepEqual(db.auditLogs[0].after, { description: "December" });
});

test("a password reset is always logged, even if the user already had to change it, and never holds the password", async () => {
  db.users.find((u) => u.id === 10).mustChangePassword = true;

  const res = await send("POST", "/api/users/10/reset-password");
  assert.equal(res.status, 200);
  assert.equal(db.auditLogs.length, 1);
  const [row] = db.auditLogs;
  assert.deepEqual(
    { action: row.action, entity: row.entity, entity_id: row.entity_id, actor_id: row.actor_id },
    { action: "UPDATE", entity: "USER", entity_id: 10, actor_id: ADMIN_ID },
  );
  assert.deepEqual(row.before, {});
  assert.deepEqual(row.after, { passwordReset: true });

  const stored = JSON.stringify(row);
  assert.ok(!stored.includes(res.body.data.temporaryPassword));
  assert.ok(!stored.includes(db.users.find((u) => u.id === 10).password));
  assert.doesNotMatch(stored, /password"|tokenVersion/);
});

// ---- Deactivation: the real one ends every session; a repeat changes nothing
const OLD_REVOKE = new Date("2026-11-20T08:00:00Z");
const seedTokens = () => {
  db.refreshTokens = [
    { id: 1, userId: 10, familyId: "a", revokedAt: null },
    { id: 2, userId: 10, familyId: "b", revokedAt: null },
    { id: 3, userId: 10, familyId: "c", revokedAt: OLD_REVOKE },
    { id: 4, userId: 11, familyId: "d", revokedAt: OLD_REVOKE },
    { id: 5, userId: STAFF_ID, familyId: "e", revokedAt: null },
  ];
};
const tokenOf = (id) => db.refreshTokens.find((t) => t.id === id);

test("deactivating an active user: inactive, tokenVersion + 1 once, live refresh tokens revoked, one audit row", async () => {
  seedTokens();
  const started = Date.now();

  const res = await send("PATCH", "/api/users/10/deactivate");
  assert.equal(res.status, 200);
  assert.equal(res.body.data.isActive, false);

  const target = db.users.find((u) => u.id === 10);
  assert.equal(target.isActive, false);
  assert.equal(target.tokenVersion, 5, "incremented exactly once (was 4)");

  // Both live tokens of user 10 are revoked now; an old revocation keeps its date.
  assert.ok(tokenOf(1).revokedAt.getTime() >= started);
  assert.ok(tokenOf(2).revokedAt.getTime() >= started);
  assert.equal(tokenOf(3).revokedAt, OLD_REVOKE);
  // Other users' tokens are untouched.
  assert.equal(tokenOf(4).revokedAt, OLD_REVOKE);
  assert.equal(tokenOf(5).revokedAt, null);

  assert.equal(db.auditLogs.length, 1);
  const [row] = db.auditLogs;
  assert.deepEqual(
    { action: row.action, entity: row.entity, entity_id: row.entity_id, actor_id: row.actor_id },
    { action: "UPDATE", entity: "USER", entity_id: 10, actor_id: ADMIN_ID },
  );
  assert.deepEqual(row.before, { isActive: true });
  assert.deepEqual(row.after, { isActive: false });
});

test("deactivating an already inactive user changes nothing: no tokenVersion bump, no revocation, no audit row", async () => {
  seedTokens();
  // A token that is (oddly) still live shows that nothing is revoked again.
  db.refreshTokens.push({ id: 6, userId: 11, familyId: "f", revokedAt: null });
  const userBefore = structuredClone(db.users.find((u) => u.id === 11));
  const tokensBefore = structuredClone(db.refreshTokens);

  const res = await send("PATCH", "/api/users/11/deactivate");
  assert.equal(res.status, 200);
  assert.equal(res.body.data.id, 11);
  assert.equal(res.body.data.isActive, false);
  assert.equal(res.body.data.password, undefined);
  assert.equal(res.body.data.tokenVersion, undefined);

  assert.deepEqual(db.users.find((u) => u.id === 11), userBefore, "user row untouched (tokenVersion stays 4)");
  assert.deepEqual(db.refreshTokens, tokensBefore, "no refresh token revoked or changed");
  assert.equal(db.auditLogs.length, 0);
});

test("deactivating twice: the second request changes nothing", async () => {
  seedTokens();
  assert.equal((await send("PATCH", "/api/users/10/deactivate")).status, 200);
  const tokensAfterFirst = structuredClone(db.refreshTokens);

  assert.equal((await send("PATCH", "/api/users/10/deactivate")).status, 200);
  assert.equal(db.users.find((u) => u.id === 10).tokenVersion, 5);
  assert.deepEqual(db.refreshTokens, tokensAfterFirst);
  assert.equal(db.auditLogs.length, 1);
});

test("if the deactivation's audit row cannot be saved, status, tokenVersion and refresh tokens are all rolled back", async () => {
  seedTokens();
  const tokensBefore = structuredClone(db.refreshTokens);
  failOn = "auditLog.create";

  const res = await send("PATCH", "/api/users/10/deactivate");
  assert.equal(res.status, 500);

  const target = db.users.find((u) => u.id === 10);
  assert.deepEqual({ isActive: target.isActive, tokenVersion: target.tokenVersion }, { isActive: true, tokenVersion: 4 });
  assert.deepEqual(db.refreshTokens, tokensBefore);
  assert.equal(db.auditLogs.length, 0);
});

// =============================================================================
// Same transaction: no audit row, no change
// =============================================================================

const ROLLBACKS = [
  ["a price change", "PUT /api/products/:id", () => assert.equal(db.products[0].selling_price.toFixed(2), "10.00")],
  ["a sale (stock is put back)", "POST /api/sales/", () => {
    assert.equal(db.sales.length, 1);
    assert.equal(db.inventory[0].quantity, 50);
    assert.equal(db.movements.length, 0);
  }],
  ["a sale void", "POST /api/sales/:id/void", () => {
    assert.equal(db.sales[0].status, "COMPLETED");
    assert.equal(db.inventory[0].quantity, 50);
  }],
  ["a purchase void", "POST /api/purchase/:id/void", () => {
    assert.equal(db.purchases[0].status, "COMPLETED");
    assert.equal(db.inventory[0].quantity, 50);
  }],
  ["an expense delete", "DELETE /api/expenses/:id", () => assert.equal(db.expenses.length, 1)],
  ["a stock-in", "POST /api/inventory/stock-in", () => assert.equal(db.inventory[0].quantity, 50)],
  ["a deactivation", "PATCH /api/users/:id/deactivate", () => assert.equal(db.users.find((u) => u.id === 10).isActive, true)],
  ["a new user", "POST /api/users/", () => assert.equal(db.users.length, 5)],
  ["an expense update", "PUT /api/expenses/:id", () => assert.equal(db.expenses[0].amount.toFixed(2), "300.00")],
  ["a role change", "PATCH /api/users/:id/role", () => assert.equal(db.users.find((u) => u.id === 10).role_id, 3)],
  ["a re-activation", "PATCH /api/users/:id/activate", () => assert.equal(db.users.find((u) => u.id === 11).isActive, false)],
  ["a supplier change", "PUT /api/purchase/:id", () => assert.equal(db.purchases[0].supplier_id, 1)],
  ["a password reset", "POST /api/users/:id/reset-password", () => {
    const target = db.users.find((u) => u.id === 10);
    assert.deepEqual(
      { password: target.password, mustChangePassword: target.mustChangePassword, tokenVersion: target.tokenVersion },
      { password: SECRET_HASH, mustChangePassword: false, tokenVersion: 4 },
    );
  }],
];

for (const [what, route, unchanged] of ROLLBACKS) {
  test(`if the audit row cannot be saved, ${what} is rolled back`, async () => {
    failOn = "auditLog.create";
    const res = await CASES[route].send();
    assert.equal(res.status, 500);
    assert.equal(db.auditLogs.length, 0);
    unchanged();
  });
}

test("without a logged-in user nothing is written (no anonymous changes)", async () => {
  await assert.rejects(
    expenseService.createExpense({ title: "x", category: "OTHER", amount: "1.00" }, { ip: "127.0.0.1" }),
    (error) => error.statusCode === 401,
  );
  await assert.rejects(
    auditService.recordAudit(fakePrisma, { actor: null, action: "CREATE", entity: "EXPENSE", entityId: 1 }),
    (error) => error.statusCode === 401,
  );
  assert.equal(db.expenses.length, 1);
  assert.equal(db.auditLogs.length, 0);
});

// =============================================================================
// The audit service
// =============================================================================

test("recordAudit stores actor, action, entity, id, ip, before and after; null before for CREATE", async () => {
  await auditService.recordAudit(fakePrisma, {
    actor: { id: 2, ip: "10.1.2.3" },
    action: "CREATE",
    entity: "PRODUCT",
    entityId: "7",
    after: { id: 7, selling_price: D("12.5"), createdAt: new Date("2026-12-01T10:00:00Z") },
  });
  const [row] = db.auditLogs;
  assert.equal(row.actor_id, 2);
  assert.equal(row.action, "CREATE");
  assert.equal(row.entity, "PRODUCT");
  assert.equal(row.entity_id, 7);
  assert.equal(row.ip, "10.1.2.3");
  assert.equal(row.before, null);
  // Money as an exact string, dates as ISO strings.
  assert.deepEqual(row.after, { id: 7, selling_price: "12.50", createdAt: "2026-12-01T10:00:00.000Z" });
});

test("recordAudit refuses an unknown action or entity", async () => {
  await assert.rejects(
    auditService.recordAudit(fakePrisma, { actor: { id: 1 }, action: "HACK", entity: "PRODUCT", entityId: 1 }),
    /Unknown audit action/,
  );
  assert.equal(db.auditLogs.length, 0);
});

test("snapshots drop passwords, hashes and tokens at any depth", () => {
  const cleaned = auditService.toAuditJson({
    id: 1,
    password: "x",
    tokenVersion: 3,
    nested: { token_hash: "y", refreshToken: "z", keep: true, list: [{ accessToken: "a", ok: 1 }] },
    temporaryPassword: "t",
  });
  assert.deepEqual(cleaned, { id: 1, nested: { keep: true, list: [{ ok: 1 }] } });
});

test("hasChanges is true only when changedFields found a changed field", () => {
  const { changedFields, hasChanges } = auditService;
  assert.equal(hasChanges(changedFields({ amount: D("10") }, { amount: "10.00" }, ["amount"])), false);
  assert.equal(hasChanges(changedFields({ a: 1 }, { a: 1 }, [])), false);
  assert.equal(hasChanges(changedFields({ a: 1 }, { a: 2 }, ["a"])), true);
  assert.equal(hasChanges(changedFields({ a: null }, { a: "x" }, ["a"])), true);
});

test("IPs: IPv4-mapped IPv6 becomes plain IPv4; anything that is not an IP becomes null", () => {
  assert.equal(auditService.normalizeIp("::ffff:10.0.0.5"), "10.0.0.5");
  assert.equal(auditService.normalizeIp("2001:db8::1"), "2001:db8::1");
  assert.equal(auditService.normalizeIp("127.0.0.1"), "127.0.0.1");
  assert.equal(auditService.normalizeIp("not an ip"), null);
  assert.equal(auditService.normalizeIp(undefined), null);
  assert.deepEqual(auditService.actorFromRequest({ user: { id: 4 }, ip: "::ffff:1.2.3.4" }), { id: 4, ip: "1.2.3.4" });
});

test("changedFields keeps only fields whose value changed (10 and 10.00 are the same price)", () => {
  const changes = auditService.changedFields(
    { name: "Soap", selling_price: D("10"), cost_price: D("6"), category_id: 1 },
    { name: "Soap", selling_price: D("10.00"), cost_price: D("6.50"), category_id: null },
    ["name", "selling_price", "cost_price", "category_id"],
  );
  assert.deepEqual(changes, {
    before: { cost_price: "6.00", category_id: 1 },
    after: { cost_price: "6.50", category_id: null },
  });
});

// =============================================================================
// GET /api/audit-logs (ADMIN)
// =============================================================================

const logRow = (id, fields) => ({
  id,
  actor_id: ADMIN_ID,
  action: "UPDATE",
  entity: "PRODUCT",
  entity_id: 1,
  before: null,
  after: null,
  ip: "127.0.0.1",
  ...fields,
});

const seedLogs = () => {
  db.auditLogs = [
    logRow(1, { action: "CREATE", entity: "PRODUCT", entity_id: 1, timestamp: new Date("2026-11-30T08:00:00Z") }),
    // 23:59:59 on 1 December in Kigali (UTC+2).
    logRow(2, { actor_id: MANAGER_ID, entity: "PRODUCT", entity_id: 1, timestamp: new Date("2026-12-01T21:59:59Z"), before: { selling_price: "10.00" }, after: { selling_price: "12.00" } }),
    // 00:00:00 on 2 December in Kigali.
    logRow(3, { actor_id: MANAGER_ID, action: "VOID", entity: "SALE", entity_id: 1, timestamp: new Date("2026-12-01T22:00:00Z") }),
    logRow(4, { actor_id: STAFF_ID, action: "CREATE", entity: "SALE", entity_id: 2, timestamp: new Date("2026-12-02T10:00:00Z") }),
    logRow(5, { action: "DELETE", entity: "EXPENSE", entity_id: 1, timestamp: new Date("2026-12-03T10:00:00Z") }),
  ];
};

const ids = (res) => res.body.data.logs.map((log) => log.id);

test("ADMIN reads the log newest first, with who did it (no password) and paging info", async () => {
  seedLogs();
  const res = await send("GET", "/api/audit-logs");

  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.body), ["data"]);
  assert.deepEqual(ids(res), [5, 4, 3, 2, 1]);
  assert.deepEqual(res.body.data.pagination, { page: 1, pageSize: 20, total: 5, totalPages: 1 });

  const priceChange = res.body.data.logs.find((log) => log.id === 2);
  assert.deepEqual(priceChange.actor, { id: MANAGER_ID, name: "Manager", email: "manager@test.local" });
  assert.deepEqual(priceChange.before, { selling_price: "10.00" });
  assert.deepEqual(priceChange.after, { selling_price: "12.00" });
  assert.equal(priceChange.timestamp, "2026-12-01T21:59:59.000Z");
  assert.ok(!JSON.stringify(res.body).includes(SECRET_HASH));
});

test("MANAGER and STAFF get 403, no token gets 401", async () => {
  assert.equal((await send("GET", "/api/audit-logs", { role: "MANAGER" })).status, 403);
  assert.equal((await send("GET", "/api/audit-logs", { role: "STAFF" })).status, 403);
  assert.equal((await send("GET", "/api/audit-logs", { role: null })).status, 401);
});

test("filters: actor, action, entity, entity id", async () => {
  seedLogs();
  assert.deepEqual(ids(await send("GET", `/api/audit-logs?actorId=${MANAGER_ID}`)), [3, 2]);
  assert.deepEqual(ids(await send("GET", "/api/audit-logs?action=CREATE")), [4, 1]);
  assert.deepEqual(ids(await send("GET", "/api/audit-logs?entity=SALE")), [4, 3]);
  assert.deepEqual(ids(await send("GET", "/api/audit-logs?entity=PRODUCT&entityId=1")), [2, 1]);
  assert.deepEqual(
    ids(await send("GET", `/api/audit-logs?actorId=${MANAGER_ID}&action=VOID&entity=SALE&entityId=1`)),
    [3],
  );
});

test("date range: days are whole Kigali days; exact date-times also work", async () => {
  seedLogs();
  // 1 December in Kigali ends at 21:59:59Z: row 2 is in, row 3 is not.
  assert.deepEqual(ids(await send("GET", "/api/audit-logs?from=2026-12-01&to=2026-12-01")), [2]);
  assert.deepEqual(ids(await send("GET", "/api/audit-logs?from=2026-12-02")), [5, 4, 3]);
  assert.deepEqual(ids(await send("GET", "/api/audit-logs?to=2026-11-30")), [1]);
  assert.deepEqual(
    ids(await send("GET", "/api/audit-logs?from=2026-12-01T22:00:00Z&to=2026-12-02T10:00:00Z")),
    [4, 3],
  );
});

test("pagination: page and pageSize, with total and totalPages", async () => {
  seedLogs();
  const res = await send("GET", "/api/audit-logs?page=2&pageSize=2");
  assert.deepEqual(ids(res), [3, 2]);
  assert.deepEqual(res.body.data.pagination, { page: 2, pageSize: 2, total: 5, totalPages: 3 });

  const past = await send("GET", "/api/audit-logs?page=9&pageSize=2");
  assert.deepEqual(ids(past), []);
  assert.equal(past.body.data.pagination.total, 5);
});

test("invalid query parameters are a 400 VALIDATION_ERROR", async () => {
  const bad = [
    "actorId=abc",
    "actorId=0",
    "entityId=-1&entity=SALE",
    "action=HACK",
    "action=create",
    "entity=CATEGORY",
    "entityId=5", // needs entity
    "from=2026-12-05&to=2026-12-01", // to before from
    "from=2026-02-30",
    "from=yesterday",
    "to=2026-12-01T10:00:00", // no time zone
    "page=0",
    "pageSize=101",
    "action=VOID&action=CREATE", // one value per filter
    "sort=asc", // unknown filter
  ];
  for (const query of bad) {
    const res = await send("GET", `/api/audit-logs?${query}`);
    assert.equal(res.status, 400, query);
    assert.equal(res.body.error.code, "VALIDATION_ERROR", query);
  }
});

test("audit rows cannot be created, changed or deleted through the API", async () => {
  seedLogs();
  const before = JSON.stringify(db.auditLogs);
  for (const [method, url] of [
    ["POST", "/api/audit-logs"],
    ["PUT", "/api/audit-logs"],
    ["PATCH", "/api/audit-logs"],
    ["DELETE", "/api/audit-logs"],
    ["PUT", "/api/audit-logs/1"],
    ["PATCH", "/api/audit-logs/1"],
    ["DELETE", "/api/audit-logs/1"],
  ]) {
    const admin = await send(method, url, { body: { action: "CREATE", actor_id: 3 } });
    assert.equal(admin.status, 405, `${method} ${url}`);
    assert.equal(admin.body.error.code, "METHOD_NOT_ALLOWED");
    assert.equal((await send(method, url, { role: "MANAGER" })).status, 403, `${method} ${url}`);
    assert.equal((await send(method, url, { role: null })).status, 401, `${method} ${url}`);
  }
  assert.equal(JSON.stringify(db.auditLogs), before);
});

// =============================================================================
// Migration
// =============================================================================

test("the migration only adds audit_logs, its enums, indexes, a RESTRICT key and an append-only trigger", () => {
  const sql = fs.readFileSync(
    path.join(__dirname, "..", "prisma", "migrations", "20261212100000_audit_logs", "migration.sql"),
    "utf8",
  );
  const code = sql.replace(/--.*$/gm, "");

  assert.match(code, /CREATE TYPE "AuditAction" AS ENUM \('CREATE', 'UPDATE', 'VOID', 'DELETE'\)/);
  assert.match(code, /CREATE TYPE "AuditEntity" AS ENUM \('PRODUCT', 'USER', 'SALE', 'SALE_RETURN', 'PURCHASE', 'EXPENSE', 'INVENTORY'\)/);
  for (const column of [
    /"actor_id" INTEGER NOT NULL/,
    /"action" "AuditAction" NOT NULL/,
    /"entity" "AuditEntity" NOT NULL/,
    /"entity_id" INTEGER NOT NULL/,
    /"before" JSONB,/,
    /"after" JSONB,/,
    /"ip" VARCHAR\(45\),/,
    /"timestamp" TIMESTAMPTZ\(6\) NOT NULL DEFAULT CURRENT_TIMESTAMP/,
  ]) {
    assert.match(code, column);
  }
  assert.match(code, /FOREIGN KEY \("actor_id"\) REFERENCES "users"\("id"\) ON DELETE RESTRICT/);
  for (const index of ["timestamp", "actor_id, timestamp", "entity, entity_id, timestamp", "action, timestamp"]) {
    const columns = index.split(", ").map((c) => `"${c}"`).join(", ");
    assert.ok(code.includes(`ON "audit_logs"(${columns})`), index);
  }
  assert.match(code, /BEFORE UPDATE OR DELETE ON "audit_logs"\s+FOR EACH ROW/);
  assert.match(code, /BEFORE TRUNCATE ON "audit_logs"/);
  assert.match(code, /RAISE EXCEPTION/);

  // Additions only: nothing dropped, and no other table altered.
  assert.doesNotMatch(code, /\bDROP\b|\bRENAME\b|\bUPDATE\s+"|\bDELETE\s+FROM\b/i);
  for (const altered of code.matchAll(/ALTER TABLE "(\w+)"/g)) {
    assert.equal(altered[1], "audit_logs");
  }
});
