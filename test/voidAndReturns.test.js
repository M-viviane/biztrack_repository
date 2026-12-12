// Mistakes are corrected with a visible reversal, never by deleting:
// - sales and purchases are VOIDED (who, when, why) and their stock is
//   reversed with compensating movements, all in one transaction
// - DELETE on sales and purchases is 405; PUT on a purchase changes only
//   the supplier
// - part of a sale can be returned; reports subtract returns, leave voided
//   sales out, and cost of goods sold uses the saved unit_cost
//
// Goes through the real Express app over HTTP, with an in-memory fake
// Prisma client that behaves like the real one where it matters here:
// - $transaction rolls back everything on error
// - inventory.updateMany checks `quantity >= n` and changes the row in one
//   step (like UPDATE ... WHERE), so stock can never go below 0
// - money is Decimal, like Prisma returns it

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { tokenFor, withSessionUsers } = require("./helpers/session");

process.env.JWT_SECRET = "test-only-secret";

const { Decimal, sumMoney, toMoney } = require("../src/utils/money");

const D = (value) => new Decimal(value);
const money = (value) => (value === null ? null : toMoney(value).toFixed(2));

// ---- In-memory database ----------------------------------------------------
let db;
let calls; // every model call, in order: "sale.update", "$lock sales 1", ...
let failOn; // "model.method" that throws, to test rollbacks

const COMPLETED = { status: "COMPLETED", voided_by: null, voided_at: null, void_reason: null };

const seed = () => ({
  sales: [
    // Sale 1: 3 x product 1 at 100 (cost 60), 2 x product 2 at 50 (cost 30).
    { id: 1, user_id: 5, total_amount: D("400"), sale_date: new Date("2026-12-01T10:00:00Z"), ...COMPLETED },
    // Sale 2: 4 x product 1 at 100 (cost 60).
    { id: 2, user_id: 5, total_amount: D("400"), sale_date: new Date("2026-12-02T10:00:00Z"), ...COMPLETED },
  ],
  saleItems: [
    { id: 11, sale_id: 1, product_id: 1, quantity: 3, unit_price: D("100"), total_price: D("300"), unit_cost: D("60"), returned_quantity: 0 },
    { id: 12, sale_id: 1, product_id: 2, quantity: 2, unit_price: D("50"), total_price: D("100"), unit_cost: D("30"), returned_quantity: 0 },
    { id: 21, sale_id: 2, product_id: 1, quantity: 4, unit_price: D("100"), total_price: D("400"), unit_cost: D("60"), returned_quantity: 0 },
  ],
  saleReturns: [],
  saleReturnItems: [],
  purchases: [
    // Purchase 1: 10 of product 1 on two lines (6 + 4), 5 of product 2.
    { id: 1, supplier_id: 1, user_id: 5, total_amount: D("600"), purchase_date: new Date("2026-11-30T10:00:00Z"), ...COMPLETED },
  ],
  purchaseItems: [
    { id: 101, purchase_id: 1, product_id: 1, quantity: 6, unit_cost: D("50"), total_cost: D("300") },
    { id: 102, purchase_id: 1, product_id: 1, quantity: 4, unit_cost: D("50"), total_cost: D("200") },
    { id: 103, purchase_id: 1, product_id: 2, quantity: 5, unit_cost: D("20"), total_cost: D("100") },
  ],
  inventory: [
    { productId: 1, quantity: 20 },
    { productId: 2, quantity: 8 },
  ],
  movements: [],
  auditLogs: [],
  suppliers: [{ id: 1 }, { id: 2 }],
  users: [{ id: 1, name: "Owner" }, { id: 2, name: "Manager" }, { id: 5, name: "Clerk" }],
  expenses: [{ amount: D("100") }],
});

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

const nextId = (rows) => rows.reduce((max, row) => Math.max(max, row.id), 0) + 1;
const byId = (rows, id) => rows.find((row) => row.id === id) ?? null;
const saleOf = (row) => byId(db.sales, row.sale_id);

// Applies { increment: n } / { decrement: n } / plain values.
const applyData = (row, data) => {
  for (const [key, value] of Object.entries(data)) {
    if (value && typeof value === "object" && "increment" in value) row[key] += value.increment;
    else if (value && typeof value === "object" && "decrement" in value) row[key] -= value.decrement;
    else row[key] = value;
  }
  return row;
};

// Supports the filters the services use: plain values, { gte }, and the
// relation filter { sales: { status } } on sale lines and returns.
const matches = (row, where = {}) =>
  Object.entries(where).every(([key, value]) => {
    if (key === "sales") return saleOf(row).status === value.status;
    if (value && typeof value === "object" && "gte" in value) return row[key] >= value.gte;
    return row[key] === value;
  });

const userSummary = (id) => {
  const user = id ? byId(db.users, id) : null;
  return user ? { id: user.id, name: user.name } : null;
};

const withSaleIncludes = (sale, include = {}) => {
  const out = { ...sale };
  if (include.sale_items) out.sale_items = db.saleItems.filter((l) => l.sale_id === sale.id).map((l) => ({ ...l }));
  if (include.sale_returns) {
    out.sale_returns = db.saleReturns
      .filter((r) => r.sale_id === sale.id)
      .map((r) => ({ ...r, sale_return_items: db.saleReturnItems.filter((i) => i.return_id === r.id) }));
  }
  if (include.voidedBy) out.voidedBy = userSummary(sale.voided_by);
  return out;
};

const withPurchaseIncludes = (purchase, include = {}) => {
  const out = { ...purchase };
  if (include.purchase_items) out.purchase_items = db.purchaseItems.filter((l) => l.purchase_id === purchase.id).map((l) => ({ ...l }));
  if (include.suppliers) out.suppliers = byId(db.suppliers, purchase.supplier_id);
  if (include.users) out.users = userSummary(purchase.user_id);
  if (include.voidedBy) out.voidedBy = userSummary(purchase.voided_by);
  return out;
};

const moneySum = (rows, field) => (rows.length ? sumMoney(rows.map((row) => row[field])) : null);

// What Prisma throws when update's where matches no row.
const recordNotFound = () => Object.assign(new Error("Record to update not found."), { code: "P2025" });

const models = {
  sale: {
    findUnique: ({ where, include }) => {
      const sale = byId(db.sales, where.id);
      return sale ? withSaleIncludes(sale, include) : null;
    },
    findMany: ({ where, include } = {}) =>
      db.sales.filter((s) => matches(s, where)).map((s) => withSaleIncludes(s, include)),
    update: ({ where, data, include }) => withSaleIncludes(applyData(byId(db.sales, where.id), data), include),
    count: ({ where } = {}) => db.sales.filter((s) => matches(s, where)).length,
    aggregate: ({ where }) => ({ _sum: { total_amount: moneySum(db.sales.filter((s) => matches(s, where)), "total_amount") } }),
  },
  saleItem: {
    update: ({ where, data }) => ({ ...applyData(byId(db.saleItems, where.id), data) }),
    findMany: ({ where } = {}) => db.saleItems.filter((l) => matches(l, where)).map((l) => ({ ...l })),
  },
  saleReturn: {
    create: ({ data }) => {
      const { sale_return_items: nested, ...fields } = data;
      const saleReturn = { id: nextId(db.saleReturns), created_at: new Date("2026-12-05T10:00:00Z"), ...fields };
      db.saleReturns.push(saleReturn);
      const items = nested.create.map((item) => {
        const row = { id: nextId(db.saleReturnItems), return_id: saleReturn.id, ...item };
        db.saleReturnItems.push(row);
        return row;
      });
      return { ...saleReturn, sale_return_items: items };
    },
    findMany: ({ where } = {}) => db.saleReturns.filter((r) => matches(r, where)).map((r) => ({ ...r })),
    aggregate: ({ where }) => ({ _sum: { total_amount: moneySum(db.saleReturns.filter((r) => matches(r, where)), "total_amount") } }),
  },
  purchase: {
    findUnique: ({ where, include }) => {
      const purchase = byId(db.purchases, where.id);
      return purchase ? withPurchaseIncludes(purchase, include) : null;
    },
    update: ({ where, data, include }) => {
      const purchase = db.purchases.find((p) => matches(p, where));
      if (!purchase) throw recordNotFound();
      return withPurchaseIncludes(applyData(purchase, data), include);
    },
  },
  product: { count: () => 2 },
  inventory: {
    findMany: () => db.inventory.map((i) => ({ quantity: i.quantity })),
    findUnique: ({ where }) => {
      const row = db.inventory.find((i) => i.productId === where.productId);
      return row ? { ...row } : null;
    },
    upsert: ({ where, update, create }) => {
      const row = db.inventory.find((i) => i.productId === where.productId);
      if (row) return { ...applyData(row, update) };
      db.inventory.push({ ...create });
      return { ...create };
    },
    // One step: only rows with enough stock change (UPDATE ... WHERE).
    updateMany: ({ where, data }) => {
      const rows = db.inventory.filter((i) => matches(i, where));
      rows.forEach((row) => applyData(row, data));
      return { count: rows.length };
    },
  },
  inventoryMovement: {
    create: ({ data }) => {
      const movement = { id: db.movements.length + 1, ...data };
      db.movements.push(movement);
      return movement;
    },
  },
  supplier: { findUnique: ({ where }) => byId(db.suppliers, where.id) },
  user: { findUnique: ({ where }) => byId(db.users, where.id) },
  // One audit row per change, rolled back with it (src/services/auditService.js).
  auditLog: {
    create: ({ data }) => {
      const row = { id: nextId(db.auditLogs), timestamp: new Date(), ...data };
      db.auditLogs.push(row);
      return row;
    },
  },
  expense: { aggregate: () => ({ _sum: { amount: moneySum(db.expenses, "amount") } }) },
};

const model = (name) =>
  new Proxy(
    {},
    {
      get: (_target, method) => async (args) => {
        const key = `${name}.${String(method)}`;
        calls.push(key);
        if (failOn === key) throw new Error(`simulated failure in ${key}`);
        const fn = models[name] && models[name][method];
        if (!fn) throw new Error(`fake prisma: ${key} is not implemented`);
        return fn(args);
      },
    },
  );

// Tagged template: tx.$queryRaw`SELECT id FROM "sales" WHERE id = ${id} FOR UPDATE`
const LOCKED_TABLES = { sales: "sales", purchases: "purchases" };
const queryRaw = async (strings, ...values) => {
  const sql = strings.join("?");
  const table = /FROM "(\w+)"/.exec(sql)[1];
  assert.match(sql, /FOR UPDATE/, "row lock must use FOR UPDATE");
  calls.push(`$lock ${table} ${values[0]}`);
  return byId(db[LOCKED_TABLES[table]], values[0]) ? [{ id: values[0] }] : [];
};

let inTransaction = false;

const fakePrisma = new Proxy(
  {},
  {
    get: (_target, name) => {
      if (name === "$transaction") {
        // Like the real client: if the callback throws, nothing it changed
        // is kept.
        return async (fn) => {
          const snapshot = clone(db);
          inTransaction = true;
          try {
            return await fn(fakePrisma);
          } catch (error) {
            db = snapshot;
            throw error;
          } finally {
            inTransaction = false;
          }
        };
      }
      if (name === "$queryRaw") {
        return async (...args) => {
          assert.ok(inTransaction, "row locks must be taken inside a transaction");
          return queryRaw(...args);
        };
      }
      if (typeof name !== "string" || /^[A-Z$]/.test(name)) return undefined;
      // The auth middleware's lookup of the logged-in user (see tokenFor).
      if (name === "user") return withSessionUsers(model(name));
      return model(name);
    },
  },
);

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
  console.error = () => {}; // the rollback tests log a simulated 500
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  console.error = originalConsoleError;
});

beforeEach(() => {
  db = seed();
  calls = [];
  failOn = null;
});

// The logged-in user is the owner (ADMIN, id 1) unless a test says otherwise.
const request = async (method, url, { role = "ADMIN", userId = 1, body } = {}) => {
  const res = await fetch(baseUrl + url, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${tokenFor(role, { id: userId })}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

const stock = (productId) => db.inventory.find((i) => i.productId === productId).quantity;
const trail = () =>
  db.movements.map(({ productId, quantity, type, reference, userId }) => ({ productId, quantity, type, reference, userId }));

// ---- Void a sale -------------------------------------------------------------
test("voiding a sale marks it VOIDED with who, when and why, and puts its stock back", async () => {
  const res = await request("POST", "/api/sales/1/void", {
    // A voided_by or status in the body is ignored: it comes from the token.
    body: { reason: "  Rang up the wrong customer  ", voided_by: 999, status: "COMPLETED" },
  });

  assert.equal(res.status, 200, JSON.stringify(res.body));
  const sale = db.sales[0];
  assert.equal(sale.status, "VOIDED");
  assert.equal(sale.voided_by, 1);
  assert.ok(sale.voided_at instanceof Date);
  assert.equal(sale.void_reason, "Rang up the wrong customer");
  assert.equal(res.body.data.status, "VOIDED");
  assert.deepEqual(res.body.data.voidedBy, { id: 1, name: "Owner" });
  assert.equal(res.body.data.total_amount, "400.00"); // the sale amount is kept

  // Stock back: 20 + 3 and 8 + 2, one IN movement per line, for the user.
  assert.equal(stock(1), 23);
  assert.equal(stock(2), 10);
  assert.deepEqual(trail(), [
    { productId: 1, quantity: 3, type: "IN", reference: "SALE-1-VOID", userId: 1 },
    { productId: 2, quantity: 2, type: "IN", reference: "SALE-1-VOID", userId: 1 },
  ]);

  // Nothing disappears: the sale and its lines are all still there.
  assert.equal(db.sales.length, 2);
  assert.equal(db.saleItems.length, 3);
});

test("the sale row is locked before it is read, so concurrent voids/returns wait", async () => {
  await request("POST", "/api/sales/1/void", { body: { reason: "Duplicate entry" } });

  assert.equal(calls[0], "$lock sales 1");
  assert.equal(calls[1], "sale.findUnique");
});

test("voiding a sale twice is 409 and does not put the stock back twice", async () => {
  await request("POST", "/api/sales/1/void", { body: { reason: "Duplicate entry" } });
  const res = await request("POST", "/api/sales/1/void", { body: { reason: "Again" } });

  assert.equal(res.status, 409);
  assert.equal(res.body.error.message, "Sale 1 is already voided");
  assert.equal(stock(1), 23);
  assert.equal(db.movements.length, 2);
  assert.equal(db.sales[0].void_reason, "Duplicate entry"); // first void kept
});

test("voiding after a partial return puts back only what is still out", async () => {
  await request("POST", "/api/sales/1/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 11, quantity: 2 }] },
  });
  assert.equal(stock(1), 22);

  const res = await request("POST", "/api/sales/1/void", { body: { reason: "Whole sale was wrong" } });

  assert.equal(res.status, 200, JSON.stringify(res.body));
  // 3 sold, 2 already returned: only 1 more goes back. 20 + 2 + 1 = 23.
  assert.equal(stock(1), 23);
  assert.equal(stock(2), 10);
  assert.deepEqual(
    trail().filter((m) => m.reference === "SALE-1-VOID").map((m) => [m.productId, m.quantity]),
    [
      [1, 1],
      [2, 2],
    ],
  );
});

test("a fully returned line is not restocked again by a void", async () => {
  await request("POST", "/api/sales/1/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 11, quantity: 3 }] },
  });

  await request("POST", "/api/sales/1/void", { body: { reason: "Whole sale was wrong" } });

  assert.equal(stock(1), 23); // 20 + 3 from the return, nothing from the void
  assert.deepEqual(
    trail().filter((m) => m.reference === "SALE-1-VOID").map((m) => m.productId),
    [2],
  );
});

test("a void that fails halfway changes nothing (one transaction)", async () => {
  failOn = "sale.update"; // after both lines were restocked

  const res = await request("POST", "/api/sales/1/void", { body: { reason: "Duplicate entry" } });

  assert.equal(res.status, 500);
  assert.equal(db.sales[0].status, "COMPLETED");
  assert.equal(db.sales[0].voided_by, null);
  assert.equal(stock(1), 20);
  assert.equal(stock(2), 8);
  assert.equal(db.movements.length, 0);
});

test("voiding a sale that does not exist is 404", async () => {
  const res = await request("POST", "/api/sales/99/void", { body: { reason: "Duplicate entry" } });

  assert.equal(res.status, 404);
  assert.equal(res.body.error.message, "Sale not found");
  assert.equal(db.movements.length, 0);
});

test("a void needs a non-empty reason of at most 500 characters", async () => {
  for (const body of [{}, { reason: "" }, { reason: "   " }, { reason: 42 }, { reason: "x".repeat(501) }]) {
    const res = await request("POST", "/api/sales/1/void", { body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.error.details[0].field, "reason");
  }
  assert.equal(db.sales[0].status, "COMPLETED");
  assert.deepEqual(calls, []);

  const ok = await request("POST", "/api/sales/1/void", { body: { reason: "x".repeat(500) } });
  assert.equal(ok.status, 200);
});

test("a void with an invalid id is 400", async () => {
  for (const url of ["/api/sales/abc/void", "/api/sales/0/void", "/api/purchase/1.5/void"]) {
    const res = await request("POST", url, { body: { reason: "Duplicate entry" } });
    assert.equal(res.status, 400, url);
  }
  assert.deepEqual(calls, []);
});

test("only ADMIN and MANAGER can void or record a return", async () => {
  for (const [url, body] of [
    ["/api/sales/1/void", { reason: "Duplicate entry" }],
    ["/api/purchase/1/void", { reason: "Duplicate entry" }],
    ["/api/sales/1/returns", { reason: "Damaged", items: [{ saleItemId: 11, quantity: 1 }] }],
  ]) {
    const res = await request("POST", url, { role: "STAFF", userId: 5, body });
    assert.equal(res.status, 403, url);
  }
  assert.deepEqual(calls, []);

  const manager = await request("POST", "/api/sales/1/void", {
    role: "MANAGER",
    userId: 2,
    body: { reason: "Duplicate entry" },
  });
  assert.equal(manager.status, 200);
  assert.equal(db.sales[0].voided_by, 2);
});

// ---- Void a purchase ---------------------------------------------------------
test("voiding a purchase marks it VOIDED and takes its stock back out", async () => {
  const res = await request("POST", "/api/purchase/1/void", {
    body: { reason: "Supplier invoice was for another shop", status: "COMPLETED", voided_at: null },
  });

  assert.equal(res.status, 200, JSON.stringify(res.body));
  const purchase = db.purchases[0];
  assert.equal(purchase.status, "VOIDED");
  assert.equal(purchase.voided_by, 1);
  assert.ok(purchase.voided_at instanceof Date);
  assert.equal(purchase.void_reason, "Supplier invoice was for another shop");
  assert.equal(purchase.user_id, 5); // who recorded it does not change
  assert.equal(res.body.data.total_amount, "600.00");
  assert.deepEqual(res.body.data.voidedBy, { id: 1, name: "Owner" });

  // 20 - 10 (two lines of the same product, one movement) and 8 - 5.
  assert.equal(stock(1), 10);
  assert.equal(stock(2), 3);
  assert.deepEqual(trail(), [
    { productId: 1, quantity: 10, type: "OUT", reference: "PURCHASE-1-VOID", userId: 1 },
    { productId: 2, quantity: 5, type: "OUT", reference: "PURCHASE-1-VOID", userId: 1 },
  ]);
  assert.equal(db.purchases.length, 1);
  assert.equal(db.purchaseItems.length, 3);
  assert.equal(calls[0], "$lock purchases 1");
});

test("stock is taken back with the atomic conditional update, never a plain decrement", async () => {
  await request("POST", "/api/purchase/1/void", { body: { reason: "Wrong supplier" } });

  const stockWrites = calls.filter((c) => c.startsWith("inventory.") && c !== "inventory.findUnique");
  assert.deepEqual(stockWrites, ["inventory.updateMany", "inventory.updateMany"]);
});

test("a purchase whose stock was already sold cannot be voided, and nothing changes", async () => {
  // Product 1 is fine (20 >= 10) and is taken out first; product 2 has
  // only 4 left of the 5 bought. The product 1 change must be undone.
  db.inventory[1].quantity = 4;

  const res = await request("POST", "/api/purchase/1/void", { body: { reason: "Wrong supplier" } });

  assert.equal(res.status, 409);
  assert.equal(
    res.body.error.message,
    "Cannot void purchase 1: insufficient stock for product 2 (required 5, available 4)",
  );
  assert.deepEqual(res.body.error.details, { productId: 2, required: 5, available: 4 });
  assert.equal(stock(1), 20);
  assert.equal(stock(2), 4);
  assert.equal(db.movements.length, 0);
  assert.equal(db.purchases[0].status, "COMPLETED");
  assert.equal(db.purchases[0].voided_by, null);
});

test("a purchase that added 10 cannot be voided when only 6 are left", async () => {
  db.inventory[0].quantity = 6;

  const res = await request("POST", "/api/purchase/1/void", { body: { reason: "Wrong supplier" } });

  assert.equal(res.status, 409);
  assert.deepEqual(res.body.error.details, { productId: 1, required: 10, available: 6 });
  assert.equal(stock(1), 6); // never below 0, never partly taken
  assert.equal(stock(2), 8);
  assert.equal(db.purchases[0].status, "COMPLETED");
});

test("a purchase void that fails after taking the stock changes nothing", async () => {
  failOn = "purchase.update";

  const res = await request("POST", "/api/purchase/1/void", { body: { reason: "Wrong supplier" } });

  assert.equal(res.status, 500);
  assert.equal(stock(1), 20);
  assert.equal(stock(2), 8);
  assert.equal(db.movements.length, 0);
  assert.equal(db.purchases[0].status, "COMPLETED");
});

test("voiding a purchase twice is 409; an unknown purchase is 404", async () => {
  await request("POST", "/api/purchase/1/void", { body: { reason: "Wrong supplier" } });
  const again = await request("POST", "/api/purchase/1/void", { body: { reason: "Wrong supplier" } });

  assert.equal(again.status, 409);
  assert.equal(again.body.error.message, "Purchase 1 is already voided");
  assert.equal(stock(1), 10);
  assert.equal(db.movements.length, 2);

  const missing = await request("POST", "/api/purchase/99/void", { body: { reason: "Wrong supplier" } });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.message, "Purchase not found");
});

// ---- No deletes, PUT only for non-financial fields ---------------------------
test("DELETE on a purchase or a sale is 405 and points to /void; nothing is removed", async () => {
  for (const url of ["/api/purchase/1", "/api/sales/1"]) {
    const res = await request("DELETE", url);
    assert.equal(res.status, 405, url);
    assert.equal(res.body.error.code, "METHOD_NOT_ALLOWED");
    assert.match(res.body.error.message, /POST \/api\/(purchase|sales)\/:id\/void/);
  }
  assert.equal(db.purchases.length, 1);
  assert.equal(db.purchaseItems.length, 3);
  assert.equal(db.sales.length, 2);
  assert.equal(db.saleItems.length, 3);
  assert.deepEqual(calls, []);
});

test("the purchase service no longer has a delete", () => {
  const purchaseService = require("../src/services/purchaseService");
  assert.equal(purchaseService.deletePurchase, undefined);

  for (const file of ["purchaseService.js", "saleService.js"]) {
    const source = fs.readFileSync(path.join(__dirname, "..", "src", "services", file), "utf8");
    assert.doesNotMatch(source, /\.delete(Many)?\(/, file);
  }
});

test("PUT on a purchase refuses financial, status and void fields with 400 and changes nothing", async () => {
  for (const extra of [
    { items: [{ productId: 1, quantity: 1, unitCost: 1 }] },
    { total_amount: 1 },
    { totalAmount: 1 },
    { quantity: 3 },
    { unitCost: "1.00" },
    { status: "VOIDED" },
    { voided_by: 1 },
    { voided_at: "2026-12-01T00:00:00Z" },
    { void_reason: "x" },
  ]) {
    const res = await request("PUT", "/api/purchase/1", { body: { supplierId: 2, ...extra } });
    assert.equal(res.status, 400, JSON.stringify(extra));
    assert.match(res.body.error.details[0].message, /void the purchase and record a new one/);
    assert.match(res.body.error.details[0].message, new RegExp(Object.keys(extra)[0]));
  }
  assert.deepEqual(calls, []);
  assert.equal(db.purchases[0].supplier_id, 1);
});

test("PUT on a purchase changes only the supplier; the recording user stays", async () => {
  const res = await request("PUT", "/api/purchase/1", { body: { supplierId: 2, userId: 1 } });

  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(db.purchases[0].supplier_id, 2);
  assert.equal(db.purchases[0].user_id, 5);
  assert.equal(money(db.purchases[0].total_amount), "600.00");
  assert.equal(db.purchases[0].status, "COMPLETED");
});

test("a voided purchase cannot be edited", async () => {
  await request("POST", "/api/purchase/1/void", { body: { reason: "Wrong supplier" } });

  const res = await request("PUT", "/api/purchase/1", { body: { supplierId: 2 } });

  assert.equal(res.status, 409);
  assert.equal(res.body.error.message, "Purchase 1 is voided and cannot be changed");
  assert.equal(db.purchases[0].supplier_id, 1);
});

// ---- Partial returns -----------------------------------------------------------
test("a partial return stores the refund at the sold price and puts the units back", async () => {
  const res = await request("POST", "/api/sales/1/returns", {
    body: {
      reason: "Customer changed their mind",
      // Client prices, totals and user ids are ignored.
      items: [
        { saleItemId: 11, quantity: 2, unitPrice: 1, total_price: 1 },
        { saleItemId: 12, quantity: 1 },
      ],
      totalAmount: 1,
      user_id: 999,
    },
  });

  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.data.total_amount, "250.00"); // 2 x 100 + 1 x 50
  assert.equal(res.body.data.user_id, 1);
  assert.equal(res.body.data.reason, "Customer changed their mind");
  assert.deepEqual(
    res.body.data.sale_return_items.map(({ sale_item_id, product_id, quantity, unit_price, total_price }) => ({
      sale_item_id,
      product_id,
      quantity,
      unit_price,
      total_price,
    })),
    [
      { sale_item_id: 11, product_id: 1, quantity: 2, unit_price: "100.00", total_price: "200.00" },
      { sale_item_id: 12, product_id: 2, quantity: 1, unit_price: "50.00", total_price: "50.00" },
    ],
  );

  assert.equal(db.sales[0].status, "COMPLETED");
  assert.equal(money(db.sales[0].total_amount), "400.00"); // the sale is not rewritten
  assert.equal(db.saleItems[0].returned_quantity, 2);
  assert.equal(db.saleItems[1].returned_quantity, 1);
  assert.equal(db.saleItems.length, 3);
  assert.equal(stock(1), 22);
  assert.equal(stock(2), 9);
  assert.deepEqual(trail(), [
    { productId: 1, quantity: 2, type: "IN", reference: "SALE-1-RETURN-1", userId: 1 },
    { productId: 2, quantity: 1, type: "IN", reference: "SALE-1-RETURN-1", userId: 1 },
  ]);
  assert.equal(calls[0], "$lock sales 1");
});

test("return refunds are exact Decimal amounts", async () => {
  db.sales.push({ id: 3, user_id: 5, total_amount: D("0.30"), sale_date: new Date("2026-12-03T10:00:00Z"), ...COMPLETED });
  db.saleItems.push({ id: 31, sale_id: 3, product_id: 2, quantity: 3, unit_price: D("0.10"), total_price: D("0.30"), unit_cost: D("0.05"), returned_quantity: 0 });

  const res = await request("POST", "/api/sales/3/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 31, quantity: 1 }, { saleItemId: 31, quantity: 2 }] },
  });

  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.data.total_amount, "0.30"); // not 0.30000000000000004
  assert.ok(Decimal.isDecimal(db.saleReturns[0].total_amount));
  assert.ok(Decimal.isDecimal(db.saleReturnItems[0].unit_price));
});

test("several returns are allowed up to the quantity sold, never more", async () => {
  const first = await request("POST", "/api/sales/1/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 11, quantity: 2 }] },
  });
  assert.equal(first.status, 201);

  const tooMany = await request("POST", "/api/sales/1/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 11, quantity: 2 }] },
  });

  assert.equal(tooMany.status, 409);
  assert.equal(tooMany.body.error.message, "Only 1 unit(s) of sale line 11 can still be returned");
  assert.deepEqual(tooMany.body.error.details, { saleItemId: 11, requested: 2, returnable: 1 });
  assert.equal(db.saleReturns.length, 1);
  assert.equal(stock(1), 22);

  const rest = await request("POST", "/api/sales/1/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 11, quantity: 1 }] },
  });
  assert.equal(rest.status, 201);
  assert.equal(db.saleItems[0].returned_quantity, 3);
  assert.equal(stock(1), 23);

  const none = await request("POST", "/api/sales/1/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 11, quantity: 1 }] },
  });
  assert.equal(none.status, 409);
  assert.equal(db.saleItems[0].returned_quantity, 3);
});

test("the same line twice in one return is added together before the check", async () => {
  // 2 + 2 = 4 asked, 3 sold: refused although each entry alone would fit.
  const refused = await request("POST", "/api/sales/1/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 11, quantity: 2 }, { saleItemId: 11, quantity: 2 }] },
  });

  assert.equal(refused.status, 409);
  assert.equal(db.saleReturns.length, 0);
  assert.equal(stock(1), 20);

  // 1 + 2 = 3 fits: saved as ONE return line of 3.
  const ok = await request("POST", "/api/sales/1/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 11, quantity: 1 }, { saleItemId: 11, quantity: 2 }] },
  });

  assert.equal(ok.status, 201);
  assert.equal(db.saleReturnItems.length, 1);
  assert.equal(db.saleReturnItems[0].quantity, 3);
  assert.equal(money(db.saleReturns[0].total_amount), "300.00");
  assert.equal(stock(1), 23);
});

test("a failed return line undoes the whole return", async () => {
  // Line 11 is fine, line 12 asks for too many: nothing is saved.
  const res = await request("POST", "/api/sales/1/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 11, quantity: 1 }, { saleItemId: 12, quantity: 3 }] },
  });

  assert.equal(res.status, 409);
  assert.equal(db.saleReturns.length, 0);
  assert.equal(db.saleItems[0].returned_quantity, 0);
  assert.equal(db.movements.length, 0);
});

test("a return that fails after restocking changes nothing (one transaction)", async () => {
  failOn = "inventoryMovement.create";

  const res = await request("POST", "/api/sales/1/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 11, quantity: 1 }] },
  });

  assert.equal(res.status, 500);
  assert.equal(db.saleReturns.length, 0);
  assert.equal(db.saleReturnItems.length, 0);
  assert.equal(db.saleItems[0].returned_quantity, 0);
  assert.equal(stock(1), 20);
});

test("a line from another sale is 404; an unknown sale is 404", async () => {
  const otherSale = await request("POST", "/api/sales/1/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 21, quantity: 1 }] },
  });
  assert.equal(otherSale.status, 404);
  assert.equal(otherSale.body.error.message, "Sale line 21 is not part of sale 1");
  assert.equal(db.saleItems[2].returned_quantity, 0);

  const missing = await request("POST", "/api/sales/99/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 11, quantity: 1 }] },
  });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.message, "Sale not found");
  assert.equal(db.movements.length, 0);
});

test("a voided sale cannot take returns", async () => {
  await request("POST", "/api/sales/1/void", { body: { reason: "Duplicate entry" } });

  const res = await request("POST", "/api/sales/1/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 11, quantity: 1 }] },
  });

  assert.equal(res.status, 409);
  assert.equal(res.body.error.message, "Sale 1 is voided; its stock was already reversed");
  assert.equal(db.saleReturns.length, 0);
  assert.equal(stock(1), 23); // only the void's restock
});

test("return input is validated", async () => {
  for (const [body, field] of [
    [{ items: [{ saleItemId: 11, quantity: 1 }] }, "reason"],
    [{ reason: "   ", items: [{ saleItemId: 11, quantity: 1 }] }, "reason"],
    [{ reason: "x".repeat(501), items: [{ saleItemId: 11, quantity: 1 }] }, "reason"],
    [{ reason: "Damaged", items: [] }, "items"],
    [{ reason: "Damaged", items: [{ saleItemId: 11, quantity: 0 }] }, "items.0.quantity"],
    [{ reason: "Damaged", items: [{ saleItemId: 11, quantity: 1.5 }] }, "items.0.quantity"],
    [{ reason: "Damaged", items: [{ quantity: 1 }] }, "items.0.saleItemId"],
    [{ reason: "Damaged", items: [{ saleItemId: -1, quantity: 1 }] }, "items.0.saleItemId"],
    [
      { reason: "Damaged", items: [{ saleItemId: 11, quantity: 2147483647 }, { saleItemId: 11, quantity: 1 }] },
      "items",
    ],
  ]) {
    const res = await request("POST", "/api/sales/1/returns", { body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.ok(
      res.body.error.details.some((d) => d.field === field),
      `${field} in ${JSON.stringify(res.body.error.details)}`,
    );
  }
  assert.deepEqual(calls, []);
});

// ---- Reports leave voided sales out, subtract returns, adjust COGS --------------
test("revenue, COGS, profit, sales summary and dashboard agree after a void and a return", async () => {
  await request("POST", "/api/sales/2/void", { body: { reason: "Duplicate entry" } });
  await request("POST", "/api/sales/1/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 11, quantity: 1 }] },
  });

  // Sale 1 (400) counts, sale 2 (400) is voided; 100 came back.
  const revenue = await request("GET", "/api/reports/revenue", { role: "MANAGER", userId: 2 });
  assert.deepEqual(revenue.body.data, { revenue: "300.00", grossSales: "400.00", returns: "100.00" });

  // COGS: sale 1 only, units still sold: 2 x 60 + 2 x 30 = 180 (the
  // returned unit and voided sale 2 are not a cost).
  // grossProfit = 300 - 180 = 120; profit = 120 - 100 expenses = 20.
  const profit = await request("GET", "/api/reports/profit", { role: "MANAGER", userId: 2 });
  assert.deepEqual(profit.body.data, {
    revenue: "300.00",
    grossSales: "400.00",
    returns: "100.00",
    totalExpenses: "100.00",
    profit: "20.00",
    costOfGoodsSold: "180.00",
    grossProfit: "120.00",
    salesLinesWithoutCost: 0,
  });

  const summary = await request("GET", "/api/reports/sales-summary", { role: "MANAGER", userId: 2 });
  assert.deepEqual(summary.body.data, {
    totalSales: "400.00",
    totalReturns: "100.00",
    netSales: "300.00",
    numberOfSales: 1,
    numberOfReturns: 1,
    salesByDate: [
      { date: "2026-12-01", numberOfSales: 1, totalAmount: "400.00", numberOfReturns: 0, returnedAmount: "0.00", netAmount: "400.00" },
      { date: "2026-12-05", numberOfSales: 0, totalAmount: "0.00", numberOfReturns: 1, returnedAmount: "100.00", netAmount: "-100.00" },
    ],
  });

  const dashboard = await request("GET", "/api/dashboard", { role: "MANAGER", userId: 2 });
  assert.equal(dashboard.body.data.totalSales, 1);
  assert.equal(dashboard.body.data.totalRevenue, "300.00");
  assert.equal(dashboard.body.data.totalExpenses, "100.00");
  assert.equal(dashboard.body.data.costOfGoodsSold, "180.00");
  assert.equal(dashboard.body.data.grossProfit, "120.00");
  assert.equal(dashboard.body.data.profit, "20.00");
});

test("with no voids or returns, totals cover every sale", async () => {
  const profit = await request("GET", "/api/reports/profit");

  // 800 revenue; COGS 3 x 60 + 2 x 30 + 4 x 60 = 480; 800 - 480 - 100 = 220.
  assert.equal(profit.body.data.revenue, "800.00");
  assert.equal(profit.body.data.costOfGoodsSold, "480.00");
  assert.equal(profit.body.data.grossProfit, "320.00");
  assert.equal(profit.body.data.profit, "220.00");
});

test("returns on a sale that was later voided do not reduce revenue again", async () => {
  await request("POST", "/api/sales/1/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 11, quantity: 1 }] },
  });
  await request("POST", "/api/sales/1/void", { body: { reason: "Whole sale was wrong" } });

  // Only sale 2 is left: 400, no returns on it; COGS 4 x 60.
  const profit = await request("GET", "/api/reports/profit");
  assert.equal(profit.body.data.revenue, "400.00");
  assert.equal(profit.body.data.grossSales, "400.00");
  assert.equal(profit.body.data.returns, "0.00");
  assert.equal(profit.body.data.costOfGoodsSold, "240.00");
});

test("voided sales are still listed, with their status, returns and returned quantities", async () => {
  await request("POST", "/api/sales/1/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 11, quantity: 1 }] },
  });
  await request("POST", "/api/sales/1/void", { body: { reason: "Whole sale was wrong" } });

  const one = await request("GET", "/api/sales/1");
  assert.equal(one.body.data.status, "VOIDED");
  assert.equal(one.body.data.void_reason, "Whole sale was wrong");
  assert.equal(one.body.data.sale_returns.length, 1);
  assert.equal(one.body.data.sale_items[0].returned_quantity, 1);
  assert.equal(one.body.data.sale_items[0].unit_cost, "60.00"); // cost kept

  const all = await request("GET", "/api/sales");
  assert.equal(all.body.data.length, 2);
});

// ---- Migration -------------------------------------------------------------------
test("the migration adds status, void details, returns and their CHECKs, and nothing else", () => {
  const dir = path.join(__dirname, "..", "prisma", "migrations", "20261208140000_void_and_partial_returns");
  const sql = fs.readFileSync(path.join(dir, "migration.sql"), "utf8");

  assert.match(sql, /CREATE TYPE "RecordStatus" AS ENUM \('COMPLETED', 'VOIDED'\)/);
  for (const table of ["sales", "purchases"]) {
    assert.match(sql, new RegExp(`ALTER TABLE "${table}" ADD COLUMN\\s+"status" "RecordStatus" NOT NULL DEFAULT 'COMPLETED'`));
    assert.match(sql, new RegExp(`"${table}_void_details_check" CHECK`));
    assert.match(sql, new RegExp(`"${table}_voided_by_fkey"`));
  }
  assert.match(sql, /ALTER TABLE "sale_items" ADD COLUMN\s+"returned_quantity" INTEGER NOT NULL DEFAULT 0/);
  assert.match(sql, /CREATE TABLE "sale_returns"/);
  assert.match(sql, /CREATE TABLE "sale_return_items"/);
  assert.match(sql, /"sale_items_returned_quantity_check"/);
  assert.match(sql, /"sale_return_items_quantity_check"/);

  // Money is DECIMAL(12,2), never the old DECIMAL(255,0).
  assert.doesNotMatch(sql, /DECIMAL\(255/);
  assert.equal((sql.match(/DECIMAL\(12,2\) NOT NULL/g) || []).length, 3);

  // Only additions: no data is dropped, and unrelated tables are not touched.
  assert.doesNotMatch(sql, /\bDROP\b/i);
  assert.doesNotMatch(sql, /\bRENAME\b/i);
  assert.doesNotMatch(sql, /\bUPDATE\s+"/i);
  assert.doesNotMatch(sql, /ALTER TABLE "(users|product|inventory|expenses|categories)"/);

  const schema = fs.readFileSync(path.join(__dirname, "..", "prisma", "schema.prisma"), "utf8");
  assert.match(schema, /enum RecordStatus \{\s+COMPLETED\s+VOIDED\s+\}/);
  assert.equal((schema.match(/status\s+RecordStatus\s+@default\(COMPLETED\)/g) || []).length, 2);
  assert.match(schema, /returned_quantity\s+Int\s+@default\(0\)/);
  assert.match(schema, /model SaleReturn \{[\s\S]*?total_amount\s+Decimal\s+@db\.Decimal\(12, 2\)/);
});
