// Mistakes are corrected with a visible reversal, never by deleting:
// - sales and purchases are VOIDED (who, when, why) and their stock is
//   reversed with compensating movements, all in one transaction
// - DELETE on purchases is gone; PUT changes only non-financial fields
// - part of a sale can be returned; reports subtract returns and leave
//   voided sales out
//
// Goes through the real Express app over HTTP, with an in-memory fake
// Prisma client whose $transaction rolls back on error like the real one.

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const jwt = require("jsonwebtoken");

const TEST_SECRET = "test-only-secret";
process.env.JWT_SECRET = TEST_SECRET;

// ---- In-memory database ----------------------------------------------------
let db;
let calls; // every model call, in order: "sales.update", "$lock sales 1", ...
let failOn; // "model.method" that throws, to test rollbacks

const seed = () => ({
  sales: [
    // Sale 1: two lines. 3 x product 1 at 100, 2 x product 2 at 50.
    { id: 1, user_id: 5, total_amount: 400, sale_date: new Date("2026-12-01T10:00:00Z"), status: "COMPLETED", voided_by: null, voided_at: null, void_reason: null },
    // Sale 2: one line, 4 x product 1 at 100.
    { id: 2, user_id: 5, total_amount: 400, sale_date: new Date("2026-12-02T10:00:00Z"), status: "COMPLETED", voided_by: null, voided_at: null, void_reason: null },
  ],
  sale_items: [
    { id: 11, sale_id: 1, product_id: 1, quantity: 3, unit_price: 100, total_price: 300, returned_quantity: 0 },
    { id: 12, sale_id: 1, product_id: 2, quantity: 2, unit_price: 50, total_price: 100, returned_quantity: 0 },
    { id: 21, sale_id: 2, product_id: 1, quantity: 4, unit_price: 100, total_price: 400, returned_quantity: 0 },
  ],
  sale_returns: [],
  sale_return_items: [],
  purchases: [
    // Purchase 1: 10 of product 1 on two lines (6 + 4), 5 of product 2.
    { id: 1, supplier_id: 1, user_id: 5, total_amount: 1000, status: "COMPLETED", voided_by: null, voided_at: null, void_reason: null },
  ],
  purchase_items: [
    { id: 101, purchase_id: 1, product_id: 1, quantity: 6, unit_cost: 50, total_cost: 300 },
    { id: 102, purchase_id: 1, product_id: 1, quantity: 4, unit_cost: 50, total_cost: 200 },
    { id: 103, purchase_id: 1, product_id: 2, quantity: 5, unit_cost: 20, total_cost: 100 },
  ],
  inventory: [
    { productId: 1, quantity: 20 },
    { productId: 2, quantity: 8 },
  ],
  movements: [],
  suppliers: [{ id: 1 }, { id: 2 }],
  users: [{ id: 1, name: "Owner" }, { id: 5, name: "Clerk" }],
  expense: [{ amount: 100 }],
});

const nextId = (rows) => rows.reduce((max, row) => Math.max(max, row.id), 0) + 1;
const byId = (rows, id) => rows.find((row) => row.id === id) ?? null;

// Applies { increment: n } / { decrement: n } / plain values.
const applyData = (row, data) => {
  for (const [key, value] of Object.entries(data)) {
    if (value && typeof value === "object" && "increment" in value) row[key] += value.increment;
    else if (value && typeof value === "object" && "decrement" in value) row[key] -= value.decrement;
    else row[key] = value;
  }
  return row;
};

const matches = (row, where = {}) =>
  Object.entries(where).every(([key, value]) => {
    if (key === "sales") return byId(db.sales, row.sale_id).status === value.status;
    if (value && typeof value === "object" && "gte" in value) return row[key] >= value.gte;
    return row[key] === value;
  });

const withSaleIncludes = (sale, include = {}) => {
  const out = { ...sale };
  if (include.sale_items) out.sale_items = db.sale_items.filter((l) => l.sale_id === sale.id).map((l) => ({ ...l }));
  if (include.sale_returns) {
    out.sale_returns = db.sale_returns
      .filter((r) => r.sale_id === sale.id)
      .map((r) => ({ ...r, sale_return_items: db.sale_return_items.filter((i) => i.return_id === r.id) }));
  }
  if (include.voidedBy) out.voidedBy = sale.voided_by ? { ...byId(db.users, sale.voided_by) } : null;
  return out;
};

const withPurchaseIncludes = (purchase, include = {}) => {
  const out = { ...purchase };
  if (include.purchase_items) out.purchase_items = db.purchase_items.filter((l) => l.purchase_id === purchase.id).map((l) => ({ ...l }));
  if (include.voidedBy) out.voidedBy = purchase.voided_by ? { ...byId(db.users, purchase.voided_by) } : null;
  return out;
};

const sum = (rows, field) => rows.reduce((total, row) => total + Number(row[field] ?? 0), 0);

const models = {
  sales: {
    findUnique: ({ where, include }) => {
      const sale = byId(db.sales, where.id);
      return sale ? withSaleIncludes(sale, include) : null;
    },
    findMany: ({ where, include } = {}) => db.sales.filter((s) => matches(s, where)).map((s) => withSaleIncludes(s, include)),
    update: ({ where, data, include }) => withSaleIncludes(applyData(byId(db.sales, where.id), data), include),
    count: ({ where } = {}) => db.sales.filter((s) => matches(s, where)).length,
    aggregate: ({ where }) => ({ _sum: { total_amount: sum(db.sales.filter((s) => matches(s, where)), "total_amount") } }),
  },
  sale_items: {
    update: ({ where, data }) => applyData(byId(db.sale_items, where.id), data),
  },
  sale_returns: {
    create: ({ data }) => {
      const { sale_return_items: nested, ...fields } = data;
      const saleReturn = { id: nextId(db.sale_returns), created_at: new Date("2026-12-05T10:00:00Z"), ...fields };
      db.sale_returns.push(saleReturn);
      const items = nested.create.map((item) => ({ id: nextId(db.sale_return_items), return_id: saleReturn.id, ...item }));
      for (const item of items) db.sale_return_items.push(item);
      return { ...saleReturn, sale_return_items: items };
    },
    findMany: ({ where } = {}) => db.sale_returns.filter((r) => matches(r, where)),
    aggregate: ({ where }) => ({ _sum: { total_amount: sum(db.sale_returns.filter((r) => matches(r, where)), "total_amount") } }),
  },
  purchases: {
    findUnique: ({ where, include }) => {
      const purchase = byId(db.purchases, where.id);
      return purchase ? withPurchaseIncludes(purchase, include) : null;
    },
    update: ({ where, data, include }) => withPurchaseIncludes(applyData(byId(db.purchases, where.id), data), include),
  },
  product: { count: () => 2 },
  inventory: {
    findMany: () => db.inventory.map((i) => ({ quantity: i.quantity })),
    findUnique: ({ where }) => db.inventory.find((i) => i.productId === where.productId) ?? null,
    upsert: ({ where, update, create }) => {
      const row = db.inventory.find((i) => i.productId === where.productId);
      if (row) return applyData(row, update);
      db.inventory.push({ ...create });
      return create;
    },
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
  suppliers: { findUnique: ({ where }) => byId(db.suppliers, where.id) },
  users: { findUnique: ({ where }) => byId(db.users, where.id) },
  expense: { aggregate: () => ({ _sum: { amount: sum(db.expense, "amount") } }) },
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
    }
  );

// Tagged template: tx.$queryRaw`SELECT id FROM "sales" WHERE id = ${id} FOR UPDATE`
const queryRaw = async (strings, ...values) => {
  const sql = strings.join("?");
  const table = /FROM "(\w+)"/.exec(sql)[1];
  assert.match(sql, /FOR UPDATE/, "row lock must use FOR UPDATE");
  calls.push(`$lock ${table} ${values[0]}`);
  return byId(db[table], values[0]) ? [{ id: values[0] }] : [];
};

const fakePrisma = new Proxy(
  {},
  {
    get: (_target, name) => {
      if (name === "$transaction") {
        // Like the real client: if the callback throws, nothing it changed
        // is kept.
        return async (fn) => {
          const snapshot = structuredClone(db);
          try {
            return await fn(fakePrisma);
          } catch (error) {
            db = snapshot;
            throw error;
          }
        };
      }
      if (name === "$queryRaw") return queryRaw;
      if (typeof name !== "string" || /^[A-Z$]/.test(name)) return undefined;
      return model(name);
    },
  }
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

before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
});

beforeEach(() => {
  db = seed();
  calls = [];
  failOn = null;
});

// The logged-in user is id 1 (the owner) unless a test says otherwise.
const request = async (method, url, { role = "ADMIN", userId = 1, body } = {}) => {
  const res = await fetch(baseUrl + url, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${jwt.sign({ id: userId, role }, TEST_SECRET)}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

const stock = (productId) => db.inventory.find((i) => i.productId === productId).quantity;

// ---- Void a sale -------------------------------------------------------------
test("voiding a sale marks it VOIDED with who, when and why, and puts its stock back", async () => {
  const res = await request("POST", "/api/sales/1/void", {
    userId: 1,
    // A voided_by or status in the body is ignored: it comes from the token.
    body: { reason: "  Rang up the wrong customer  ", voided_by: 999, status: "COMPLETED" },
  });

  assert.equal(res.status, 200, JSON.stringify(res.body));
  const sale = db.sales[0];
  assert.equal(sale.status, "VOIDED");
  assert.equal(sale.voided_by, 1);
  assert.ok(sale.voided_at instanceof Date);
  assert.equal(sale.void_reason, "Rang up the wrong customer");
  assert.deepEqual(res.body.data.voidedBy, { id: 1, name: "Owner" });

  // Stock back: 20 + 3 and 8 + 2, with one IN movement per line.
  assert.equal(stock(1), 23);
  assert.equal(stock(2), 10);
  assert.deepEqual(
    db.movements.map(({ productId, quantity, type, reference }) => ({ productId, quantity, type, reference })),
    [
      { productId: 1, quantity: 3, type: "IN", reference: "SALE-1-VOID" },
      { productId: 2, quantity: 2, type: "IN", reference: "SALE-1-VOID" },
    ]
  );

  // Nothing disappears: the sale and its lines are all still there.
  assert.equal(db.sales.length, 2);
  assert.equal(db.sale_items.length, 3);
});

test("the sale row is locked before it is read, so concurrent voids/returns wait", async () => {
  await request("POST", "/api/sales/1/void", { body: { reason: "Duplicate entry" } });

  assert.equal(calls[0], "$lock sales 1");
  assert.equal(calls[1], "sales.findUnique");
});

test("voiding a sale twice is 409 and does not put the stock back twice", async () => {
  await request("POST", "/api/sales/1/void", { body: { reason: "Duplicate entry" } });
  const res = await request("POST", "/api/sales/1/void", { body: { reason: "Again" } });

  assert.equal(res.status, 409);
  assert.equal(res.body.error.message, "Sale 1 is already voided");
  assert.equal(stock(1), 23);
  assert.equal(db.movements.length, 2);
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
});

test("a void that fails halfway changes nothing (one transaction)", async () => {
  failOn = "sales.update"; // after both lines were restocked

  const res = await request("POST", "/api/sales/1/void", { body: { reason: "Duplicate entry" } });

  assert.equal(res.status, 500);
  assert.equal(db.sales[0].status, "COMPLETED");
  assert.equal(stock(1), 20);
  assert.equal(stock(2), 8);
  assert.equal(db.movements.length, 0);
});

test("voiding a sale that does not exist is 404", async () => {
  const res = await request("POST", "/api/sales/99/void", { body: { reason: "Duplicate entry" } });

  assert.equal(res.status, 404);
  assert.equal(res.body.error.message, "Sale not found");
});

test("a void needs a reason of 3 to 500 characters", async () => {
  for (const body of [{}, { reason: "" }, { reason: "  x  " }, { reason: 42 }, { reason: "x".repeat(501) }]) {
    const res = await request("POST", "/api/sales/1/void", { body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.error.details[0].field, "reason");
  }
  assert.equal(db.sales[0].status, "COMPLETED");

  const ok = await request("POST", "/api/sales/1/void", { body: { reason: "x".repeat(500) } });
  assert.equal(ok.status, 200);
});

test("only ADMIN and MANAGER can void or record a return", async () => {
  for (const [url, body] of [
    ["/api/sales/1/void", { reason: "Duplicate entry" }],
    ["/api/purchase/1/void", { reason: "Duplicate entry" }],
    ["/api/sales/1/returns", { reason: "Damaged", items: [{ saleItemId: 11, quantity: 1 }] }],
  ]) {
    assert.equal((await request("POST", url, { role: "STAFF", body })).status, 403, url);
  }
  assert.equal((await request("POST", "/api/sales/1/void", { role: "MANAGER", body: { reason: "Duplicate entry" } })).status, 200);
});

// ---- Void a purchase ---------------------------------------------------------
test("voiding a purchase marks it VOIDED and takes its stock back out", async () => {
  const res = await request("POST", "/api/purchase/1/void", { body: { reason: "Supplier invoice was for another shop" } });

  assert.equal(res.status, 200, JSON.stringify(res.body));
  const purchase = db.purchases[0];
  assert.equal(purchase.status, "VOIDED");
  assert.equal(purchase.voided_by, 1);
  assert.ok(purchase.voided_at instanceof Date);
  assert.equal(purchase.void_reason, "Supplier invoice was for another shop");

  // 20 - 10 (two lines of the same product, one movement) and 8 - 5.
  assert.equal(stock(1), 10);
  assert.equal(stock(2), 3);
  assert.deepEqual(
    db.movements.map(({ productId, quantity, type, reference }) => ({ productId, quantity, type, reference })),
    [
      { productId: 1, quantity: 10, type: "OUT", reference: "PURCHASE-1-VOID" },
      { productId: 2, quantity: 5, type: "OUT", reference: "PURCHASE-1-VOID" },
    ]
  );
  assert.equal(db.purchases.length, 1);
  assert.equal(db.purchase_items.length, 3);
  assert.equal(calls[0], "$lock purchases 1");
});

test("a purchase whose stock was already sold cannot be voided, and nothing changes", async () => {
  // Product 1 is fine (20 >= 10) and is taken out first; product 2 has
  // only 4 left of the 5 bought. The product 1 change must be undone.
  db.inventory[1].quantity = 4;

  const res = await request("POST", "/api/purchase/1/void", { body: { reason: "Wrong supplier" } });

  assert.equal(res.status, 409);
  assert.match(res.body.error.message, /only 4 is left in stock/);
  assert.deepEqual(res.body.error.details, { productId: 2, needed: 5, inStock: 4 });
  assert.equal(stock(1), 20);
  assert.equal(stock(2), 4);
  assert.equal(db.movements.length, 0);
  assert.equal(db.purchases[0].status, "COMPLETED");
});

test("voiding a purchase twice is 409; an unknown purchase is 404", async () => {
  await request("POST", "/api/purchase/1/void", { body: { reason: "Wrong supplier" } });
  const again = await request("POST", "/api/purchase/1/void", { body: { reason: "Wrong supplier" } });

  assert.equal(again.status, 409);
  assert.equal(again.body.error.message, "Purchase 1 is already voided");
  assert.equal(stock(1), 10);

  const missing = await request("POST", "/api/purchase/99/void", { body: { reason: "Wrong supplier" } });
  assert.equal(missing.status, 404);
});

// ---- No deletes, PUT only for non-financial fields ---------------------------
test("DELETE on a purchase or a sale is 405 and points to /void; nothing is removed", async () => {
  for (const url of ["/api/purchase/1", "/api/sales/1"]) {
    const res = await request("DELETE", url);
    assert.equal(res.status, 405, url);
    assert.equal(res.body.error.code, "METHOD_NOT_ALLOWED");
    assert.match(res.body.error.message, /void/);
  }
  assert.equal(db.purchases.length, 1);
  assert.equal(db.sales.length, 2);
  assert.deepEqual(calls, []);
});

test("the purchase service no longer has a delete", () => {
  const purchaseService = require("../src/services/purchaseService");
  assert.equal(purchaseService.deletePurchase, undefined);

  const source = fs.readFileSync(path.join(__dirname, "..", "src", "services", "purchaseService.js"), "utf8");
  assert.doesNotMatch(source, /\.delete(Many)?\(/);
});

test("PUT on a purchase refuses financial fields with 400 and changes nothing", async () => {
  for (const extra of [
    { items: [{ productId: 1, quantity: 1, unitCost: 1 }] },
    { total_amount: 1 },
    { totalAmount: 1 },
    { status: "VOIDED" },
    { voided_by: 1 },
  ]) {
    const res = await request("PUT", "/api/purchase/1", { body: { supplierId: 2, userId: 5, ...extra } });
    assert.equal(res.status, 400, JSON.stringify(extra));
    assert.match(res.body.error.details[0].message, /void the purchase and record a new one/);
  }
  assert.deepEqual(calls, []);
});

test("PUT on a purchase can still change the supplier and user", async () => {
  const res = await request("PUT", "/api/purchase/1", { body: { supplierId: 2, userId: 5 } });

  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(db.purchases[0].supplier_id, 2);
  assert.equal(db.purchases[0].total_amount, 1000);
});

test("a voided purchase cannot be edited", async () => {
  await request("POST", "/api/purchase/1/void", { body: { reason: "Wrong supplier" } });

  const res = await request("PUT", "/api/purchase/1", { body: { supplierId: 2, userId: 5 } });

  assert.equal(res.status, 409);
  assert.equal(res.body.error.message, "Purchase 1 is voided and cannot be changed");
  assert.equal(db.purchases[0].supplier_id, 1);
});

// ---- Partial returns -----------------------------------------------------------
test("a partial return stores the refund at the sold price and puts the units back", async () => {
  const res = await request("POST", "/api/sales/1/returns", {
    userId: 1,
    body: {
      reason: "Customer changed their mind",
      // Client prices are ignored: the refund uses the price on the line.
      items: [{ saleItemId: 11, quantity: 2, unitPrice: 1 }, { saleItemId: 12, quantity: 1 }],
      totalAmount: 1,
    },
  });

  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.data.total_amount, 2 * 100 + 1 * 50);
  assert.equal(res.body.data.user_id, 1);
  assert.equal(res.body.data.reason, "Customer changed their mind");
  assert.deepEqual(
    res.body.data.sale_return_items.map(({ sale_item_id, product_id, quantity, unit_price, total_price }) => ({
      sale_item_id, product_id, quantity, unit_price, total_price,
    })),
    [
      { sale_item_id: 11, product_id: 1, quantity: 2, unit_price: 100, total_price: 200 },
      { sale_item_id: 12, product_id: 2, quantity: 1, unit_price: 50, total_price: 50 },
    ]
  );

  assert.equal(db.sales[0].status, "COMPLETED");
  assert.equal(db.sale_items[0].returned_quantity, 2);
  assert.equal(db.sale_items[1].returned_quantity, 1);
  assert.equal(stock(1), 22);
  assert.equal(stock(2), 9);
  assert.deepEqual(
    db.movements.map((m) => m.reference),
    ["SALE-1-RETURN-1", "SALE-1-RETURN-1"]
  );
  assert.ok(db.movements.every((m) => m.type === "IN"));
  assert.equal(calls[0], "$lock sales 1");
});

test("more units than are left on a line cannot be returned, across several returns", async () => {
  const first = await request("POST", "/api/sales/1/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 11, quantity: 2 }] },
  });
  assert.equal(first.status, 201);

  const tooMany = await request("POST", "/api/sales/1/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 11, quantity: 2 }] },
  });

  assert.equal(tooMany.status, 409);
  assert.equal(tooMany.body.error.message, "Only 1 unit(s) of sale line 11 can still be returned");
  assert.equal(db.sale_returns.length, 1);
  assert.equal(stock(1), 22);

  const rest = await request("POST", "/api/sales/1/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 11, quantity: 1 }] },
  });
  assert.equal(rest.status, 201);
  assert.equal(db.sale_items[0].returned_quantity, 3);
});

test("the same line twice in one return is added together before the check", async () => {
  const res = await request("POST", "/api/sales/1/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 11, quantity: 2 }, { saleItemId: 11, quantity: 2 }] },
  });

  assert.equal(res.status, 409);
  assert.equal(db.sale_returns.length, 0);
  assert.equal(stock(1), 20);
});

test("a failed return line undoes the whole return", async () => {
  // Line 11 is fine, line 12 asks for too many: nothing is saved.
  const res = await request("POST", "/api/sales/1/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 11, quantity: 1 }, { saleItemId: 12, quantity: 3 }] },
  });

  assert.equal(res.status, 409);
  assert.equal(db.sale_returns.length, 0);
  assert.equal(db.sale_items[0].returned_quantity, 0);
  assert.equal(db.movements.length, 0);
});

test("a line from another sale is 404; a voided sale cannot take returns", async () => {
  const otherSale = await request("POST", "/api/sales/1/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 21, quantity: 1 }] },
  });
  assert.equal(otherSale.status, 404);
  assert.equal(otherSale.body.error.message, "Sale line 21 is not part of sale 1");

  await request("POST", "/api/sales/1/void", { body: { reason: "Duplicate entry" } });
  const voided = await request("POST", "/api/sales/1/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 11, quantity: 1 }] },
  });
  assert.equal(voided.status, 409);
  assert.match(voided.body.error.message, /voided/);
  assert.equal(stock(1), 23); // only the void's restock
});

test("return input is validated", async () => {
  for (const [body, field] of [
    [{ items: [{ saleItemId: 11, quantity: 1 }] }, "reason"],
    [{ reason: "Damaged", items: [] }, "items"],
    [{ reason: "Damaged", items: [{ saleItemId: 11, quantity: 0 }] }, "items.0.quantity"],
    [{ reason: "Damaged", items: [{ quantity: 1 }] }, "items.0.saleItemId"],
    [{ reason: "Damaged", items: [{ saleItemId: 11, quantity: 2147483647 }, { saleItemId: 11, quantity: 1 }] }, "items"],
  ]) {
    const res = await request("POST", "/api/sales/1/returns", { body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.ok(res.body.error.details.some((d) => d.field === field), `${field} in ${JSON.stringify(res.body.error.details)}`);
  }
  assert.deepEqual(calls, []);
});

// ---- Reports leave voided sales out and subtract returns ------------------------
test("revenue, profit, sales summary and dashboard agree after a void and a return", async () => {
  await request("POST", "/api/sales/2/void", { body: { reason: "Duplicate entry" } });
  await request("POST", "/api/sales/1/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 11, quantity: 1 }] },
  });

  // Sale 1 (400) counts, sale 2 (400) is voided; 100 came back.
  const revenue = await request("GET", "/api/reports/revenue");
  assert.deepEqual(revenue.body.data, { revenue: 300, grossSales: 400, returns: 100 });

  const profit = await request("GET", "/api/reports/profit");
  assert.deepEqual(profit.body.data, { revenue: 300, grossSales: 400, returns: 100, totalExpenses: 100, profit: 200 });

  const summary = await request("GET", "/api/reports/sales-summary");
  assert.equal(summary.body.data.totalSales, 400);
  assert.equal(summary.body.data.totalReturns, 100);
  assert.equal(summary.body.data.netSales, 300);
  assert.equal(summary.body.data.numberOfSales, 1);
  assert.deepEqual(summary.body.data.salesByDate, [
    { date: "2026-12-01", numberOfSales: 1, totalAmount: 400, numberOfReturns: 0, returnedAmount: 0, netAmount: 400 },
    { date: "2026-12-05", numberOfSales: 0, totalAmount: 0, numberOfReturns: 1, returnedAmount: 100, netAmount: -100 },
  ]);

  const dashboard = await request("GET", "/api/dashboard");
  assert.equal(dashboard.body.data.totalSales, 1);
  assert.equal(dashboard.body.data.totalRevenue, 300);
});

test("returns on a sale that was later voided do not reduce revenue again", async () => {
  await request("POST", "/api/sales/1/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 11, quantity: 1 }] },
  });
  await request("POST", "/api/sales/1/void", { body: { reason: "Whole sale was wrong" } });

  const revenue = await request("GET", "/api/reports/revenue");
  // Only sale 2 is left: 400, no returns on it.
  assert.deepEqual(revenue.body.data, { revenue: 400, grossSales: 400, returns: 0 });
});

test("voided sales are still listed, with their status and returns", async () => {
  await request("POST", "/api/sales/1/returns", {
    body: { reason: "Damaged", items: [{ saleItemId: 11, quantity: 1 }] },
  });
  await request("POST", "/api/sales/1/void", { body: { reason: "Whole sale was wrong" } });

  const one = await request("GET", "/api/sales/1");
  assert.equal(one.body.data.status, "VOIDED");
  assert.equal(one.body.data.void_reason, "Whole sale was wrong");
  assert.equal(one.body.data.sale_returns.length, 1);
  assert.equal(one.body.data.sale_items[0].returned_quantity, 1);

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
  assert.match(sql, /CREATE TABLE "sale_returns"/);
  assert.match(sql, /CREATE TABLE "sale_return_items"/);
  assert.match(sql, /"sale_items_returned_quantity_check"/);
  assert.match(sql, /"sale_return_items_quantity_check"/);

  // Only additions: no data is dropped, and unrelated drift is not swept in.
  assert.doesNotMatch(sql, /\bDROP\b/i);
  assert.doesNotMatch(sql, /ALTER TABLE "users"/);
  assert.doesNotMatch(sql, /RENAME/i);

  const schema = fs.readFileSync(path.join(__dirname, "..", "prisma", "schema.prisma"), "utf8");
  assert.match(schema, /enum RecordStatus \{\s+COMPLETED\s+VOIDED\s+\}/);
  assert.equal((schema.match(/status\s+RecordStatus @default\(COMPLETED\)/g) || []).length, 2);
  assert.match(schema, /returned_quantity Int\s+@default\(0\)/);
});
