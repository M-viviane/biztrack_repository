// The system never sells stock it does not have, even when two cashiers
// check out at the same moment.
//
// Goes through the real Express app over HTTP, with a fake Prisma client
// that behaves like Postgres where it matters for this race:
// - every call waits a turn (setImmediate), so parallel requests interleave
//   between "read the stock" and "write the stock", like real connections;
// - updateMany checks its `where` and changes the row in ONE step, like a
//   single UPDATE ... WHERE quantity >= n;
// - the CHECK (quantity >= 0) refuses negative stock (Postgres 23514);
// - a transaction that throws is rolled back.

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { tokenFor, withSessionUsers } = require("./helpers/session");

process.env.JWT_SECRET = "test-only-secret";

// ---- Fake database ----------------------------------------------------------
let db;

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

// What Prisma 7 with @prisma/adapter-pg throws for Postgres 23514.
const checkViolation = () =>
  Object.assign(new Error("Database error"), {
    code: "P2039",
    meta: {
      driverAdapterError: {
        cause: {
          originalCode: "23514",
          originalMessage:
            'new row for relation "Inventory" violates check constraint "inventory_quantity_not_negative"',
        },
      },
    },
  });

// Changes a row's stock; refuses to store a negative value (the CHECK).
// `undo` is the transaction's rollback list.
const changeStock = (row, by, undo) => {
  if (row.quantity + by < 0) throw checkViolation();
  row.quantity += by;
  undo.push(() => {
    row.quantity -= by;
  });
};

const insert = (table, data, undo) => {
  const row = { id: db.nextId++, ...data };
  db[table].push(row);
  undo.push(() => {
    db[table] = db[table].filter((r) => r !== row);
  });
  return row;
};

const models = (undo) => ({
  product: {
    findUnique: async ({ where }) => {
      await nextTurn();
      return db.products.find((p) => p.id === where.id) ?? null;
    },
    // Sales load every product of the sale with ONE findMany (saleService.js).
    findMany: async ({ where }) => {
      await nextTurn();
      return db.products.filter((p) => where.id.in.includes(p.id));
    },
  },
  inventory: {
    findUnique: async ({ where }) => {
      await nextTurn();
      const row = db.inventory.find((r) => r.productId === where.productId);
      return row ? { ...row } : null;
    },
    // ONE step after the turn: check and change, nothing can run between.
    updateMany: async ({ where, data }) => {
      db.updateManyCalls.push({ where, data });
      await nextTurn();
      const row = db.inventory.find(
        (r) => r.productId === where.productId && r.quantity >= where.quantity.gte
      );
      if (!row) return { count: 0 };
      changeStock(row, -data.quantity.decrement, undo);
      return { count: 1 };
    },
    // Plain decrement with no condition (what the old code did).
    update: async ({ where, data }) => {
      await nextTurn();
      const row = db.inventory.find((r) => r.productId === where.productId);
      changeStock(row, -data.quantity.decrement, undo);
      return { ...row };
    },
  },
  sale: { create: async ({ data }) => (await nextTurn(), insert("sales", data, undo)) },
  saleItem: {
    create: async ({ data }) => (await nextTurn(), insert("saleItems", data, undo)),
  },
  inventoryMovement: {
    create: async ({ data }) => (await nextTurn(), insert("movements", data, undo)),
  },
  // The auth middleware's lookup of the logged-in user (see tokenFor).
  user: withSessionUsers({}),
  // Audit rows (test/auditLogs.test.js checks their content).
  auditLog: { create: async ({ data }) => data },
});

const fakePrisma = {
  ...models([]),
  // A transaction that throws is rolled back.
  $transaction: async (fn) => {
    const undo = [];
    try {
      return await fn(models(undo));
    } catch (error) {
      undo.reverse().forEach((step) => step());
      throw error;
    }
  },
};

const prismaPath = path.join(__dirname, "..", "src", "config", "prisma.js");
require.cache[prismaPath] = {
  id: prismaPath,
  filename: prismaPath,
  loaded: true,
  exports: fakePrisma,
};

const app = require("../src/app");
const { takeStock, takeStockForLines } = require("../src/services/stockService");
const { errorHandler } = require("../src/middleware/errorHandler");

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
    nextId: 1,
    products: [
      { id: 1, name: "Soap", isActive: true, selling_price: 500 },
      { id: 2, name: "Rice", isActive: true, selling_price: 1200 },
    ],
    inventory: [
      { productId: 1, quantity: 10 },
      { productId: 2, quantity: 1 },
    ],
    sales: [],
    saleItems: [],
    movements: [],
    updateManyCalls: [],
  };
});

const post = async (url, body, role = "STAFF") => {
  const res = await fetch(baseUrl + url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tokenFor(role, { id: 7 })}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

const stockOf = (productId) =>
  db.inventory.find((r) => r.productId === productId).quantity;

const countStatuses = (responses) => {
  const counts = {};
  for (const { status } of responses) counts[status] = (counts[status] ?? 0) + 1;
  return counts;
};

// ---- The race ------------------------------------------------------------------
test("20 parallel sales for 10 units: exactly 10 succeed and stock ends at 0", async () => {
  const responses = await Promise.all(
    Array.from({ length: 20 }, () =>
      post("/api/sales", { items: [{ productId: 1, quantity: 1 }] })
    )
  );

  assert.deepEqual(countStatuses(responses), { 201: 10, 409: 10 });
  assert.equal(stockOf(1), 0);
  assert.equal(db.sales.length, 10);
  assert.equal(db.saleItems.length, 10);
  assert.equal(db.movements.length, 10);

  for (const refused of responses.filter((r) => r.status === 409)) {
    assert.equal(refused.body.error.code, "CONFLICT");
    assert.match(refused.body.error.message, /^Insufficient stock for product 1/);
  }
});

test("20 parallel stock-outs for 10 units: exactly 10 succeed and stock ends at 0", async () => {
  const responses = await Promise.all(
    Array.from({ length: 20 }, () =>
      post("/api/inventory/stock-out", { productId: 1, quantity: 1 }, "MANAGER")
    )
  );

  assert.deepEqual(countStatuses(responses), { 200: 10, 409: 10 });
  assert.equal(stockOf(1), 0);
  assert.equal(db.movements.length, 10);
});

test("parallel sales of different sizes never take more than there is", async () => {
  // 3 + 4 + 5 + 6 = 18 asked for 10 in stock.
  const responses = await Promise.all(
    [3, 4, 5, 6].map((quantity) =>
      post("/api/sales", { items: [{ productId: 1, quantity }] })
    )
  );

  const sold = db.saleItems.reduce((total, line) => total + line.quantity, 0);
  assert.ok(sold <= 10, `sold ${sold}`);
  assert.equal(stockOf(1), 10 - sold);
  assert.equal(db.sales.length, responses.filter((r) => r.status === 201).length);
});

test("the old read-then-update loses this race, and the CHECK still keeps stock >= 0", async () => {
  // What createSale did before: read, compare, then a plain decrement.
  const oldTakeStock = (productId) =>
    fakePrisma.$transaction(async (tx) => {
      const inventory = await tx.inventory.findUnique({ where: { productId } });
      if (inventory.quantity < 1) throw new Error("Insufficient stock");
      await tx.inventory.update({
        where: { productId },
        data: { quantity: { decrement: 1 } },
      });
    });

  const results = await Promise.allSettled(
    Array.from({ length: 20 }, () => oldTakeStock(1))
  );

  // The fake really interleaves: all 20 read "10 left", so the plain
  // decrement is only stopped by the CHECK, not by the code.
  const refusedByCheck = results.filter(
    (r) => r.status === "rejected" && r.reason.code === "P2039"
  );
  assert.equal(refusedByCheck.length, 10);
  assert.equal(stockOf(1), 0);
});

// ---- All or nothing -------------------------------------------------------------
test("a sale is all or nothing: if one product is short, nothing is taken or saved", async () => {
  const res = await post("/api/sales", {
    items: [
      { productId: 1, quantity: 2 },
      { productId: 2, quantity: 5 }, // only 1 in stock
    ],
  });

  assert.equal(res.status, 409);
  assert.equal(
    res.body.error.message,
    "Insufficient stock for product 2. Available quantity: 1"
  );
  assert.equal(stockOf(1), 10);
  assert.equal(stockOf(2), 1);
  assert.equal(db.sales.length, 0);
  assert.equal(db.saleItems.length, 0);
  assert.equal(db.movements.length, 0);
});

test("the same product on two lines is checked for the total", async () => {
  const res = await post("/api/sales", {
    items: [
      { productId: 2, quantity: 1 },
      { productId: 2, quantity: 1 },
    ],
  });

  assert.equal(res.status, 409);
  assert.equal(stockOf(2), 1);
});

// ---- The helper ------------------------------------------------------------------
test("takeStock is one conditional updateMany: quantity >= n, decrement n", async () => {
  await takeStock(fakePrisma, { productId: 1, quantity: 3 });

  assert.equal(db.updateManyCalls.length, 1);
  const [{ where, data }] = db.updateManyCalls;
  assert.deepEqual(where, { productId: 1, quantity: { gte: 3 } });
  // Only the quantity: updatedAt is @updatedAt, so Prisma sets it.
  assert.deepEqual(data, { quantity: { decrement: 3 } });
  assert.equal(stockOf(1), 7);
});

test("takeStock: count = 0 is a 409 that says why", async () => {
  await assert.rejects(takeStock(fakePrisma, { productId: 2, quantity: 2 }), {
    statusCode: 409,
    message: "Insufficient stock for product 2. Available quantity: 1",
  });
  await assert.rejects(takeStock(fakePrisma, { productId: 99, quantity: 1 }), {
    statusCode: 409,
    message: "Inventory not found for product 99",
  });
  assert.equal(stockOf(2), 1);
});

test("takeStockForLines locks products in id order and adds up repeated lines", async () => {
  await takeStockForLines(fakePrisma, [
    { productId: 2, quantity: 1 },
    { productId: 1, quantity: 2 },
    { productId: 1, quantity: 3 },
  ]);

  assert.deepEqual(
    db.updateManyCalls.map(({ where }) => [where.productId, where.quantity.gte]),
    [
      [1, 5],
      [2, 1],
    ]
  );
});

test("sales and stock-out both take stock through the helper", () => {
  const read = (file) =>
    fs.readFileSync(path.join(__dirname, "..", "src", "services", file), "utf8");

  for (const file of ["saleService.js", "inventoryService.js"]) {
    const source = read(file);
    assert.match(source, /require\("\.\/stockService"\)/, file);
    assert.doesNotMatch(source, /decrement/, `${file} must not decrement stock itself`);
  }
});

// ---- The final guard ---------------------------------------------------------------
test("the migration adds CHECK (quantity >= 0) and stops on negative stock first", () => {
  const migrations = path.join(__dirname, "..", "prisma", "migrations");
  const folder = fs
    .readdirSync(migrations)
    .find((name) => name.endsWith("_inventory_quantity_not_negative"));
  assert.ok(folder, "migration exists");

  const sql = fs.readFileSync(path.join(migrations, folder, "migration.sql"), "utf8");
  assert.match(sql, /ADD CONSTRAINT inventory_quantity_not_negative CHECK \(quantity >= 0\)/);
  assert.ok(sql.indexOf("RAISE EXCEPTION 'Stock") < sql.indexOf("ADD CONSTRAINT"));
  assert.doesNotMatch(sql, /^\s*(BEGIN|COMMIT)\s*;/m);
});

const respond = (err) => {
  const res = {
    headersSent: false,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  errorHandler(err, {}, res, () => {});
  return res;
};

test("if the CHECK ever fires, the API answers 409, not 500", () => {
  const res = respond(checkViolation());

  assert.equal(res.statusCode, 409);
  assert.deepEqual(res.body, {
    error: {
      code: "CONFLICT",
      message: "Insufficient stock: stock cannot go below 0",
      details: { constraint: "inventory_quantity_not_negative" },
    },
  });
  assert.doesNotMatch(JSON.stringify(res.body), /violates|relation/);
});
