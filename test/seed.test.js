// prisma/seed.js: creates the roles, the first ADMIN from env and (only when
// asked) demo data, and is safe to run again. Uses a fake Prisma client (no
// database). test/seed.db.test.js runs the same seed on real PostgreSQL.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcrypt");

const {
  seed,
  seedFirstAdmin,
  seedDemoData,
  readDemoSettings,
  ROLES,
  DEMO_DATA,
  DEMO_SKU_PREFIX,
  OPENING_STOCK_REFERENCE,
} = require("../prisma/seed");

// A small in-memory database. $transaction puts every table back as it was
// if the work throws, like a real rollback. `events` records the order of
// the writes, and `failOn` makes one write fail on purpose.
const fakeDb = ({
  roles = [],
  users = [],
  categories = [],
  suppliers = [],
  products = [],
  inventory = [],
  inventoryMovements = [],
  failOn = null,
} = {}) => {
  const state = {
    roles: [...roles],
    users: [...users],
    categories: [...categories],
    suppliers: [...suppliers],
    products: [...products],
    inventory: [...inventory],
    inventoryMovements: [...inventoryMovements],
  };
  const events = [];
  const transactions = [];
  let inTransaction = false;

  const matches = (row, where) =>
    Object.entries(where).every(([k, v]) => row[k] === v);

  const table = (name, key) => ({
    findUnique: async ({ where }) =>
      state[key].find((r) => matches(r, where)) ?? null,
    findFirst: async ({ where }) =>
      state[key].find((r) => matches(r, where)) ?? null,
    create: async ({ data }) => {
      assert.ok(inTransaction, `${name}.create ran outside the transaction`);
      events.push(`${name}.create`);
      if (failOn && failOn(name, data, state)) {
        throw new Error(`${name}.create failed on purpose`);
      }
      const row = { id: state[key].length + 1, ...data };
      state[key].push(row);
      return row;
    },
  });

  const prisma = {
    role: table("role", "roles"),
    user: table("user", "users"),
    category: table("category", "categories"),
    supplier: table("supplier", "suppliers"),
    product: table("product", "products"),
    inventory: table("inventory", "inventory"),
    inventoryMovement: table("inventoryMovement", "inventoryMovements"),
    $executeRaw: async (strings) => {
      assert.ok(inTransaction, "the seed lock was taken outside a transaction");
      events.push(strings.join("?"));
      return 1;
    },
    $transaction: async (work, options) => {
      transactions.push(options);
      const backup = structuredClone(state);
      inTransaction = true;
      try {
        return await work(prisma);
      } catch (error) {
        Object.assign(state, backup);
        throw error;
      } finally {
        inTransaction = false;
      }
    },
  };
  return { prisma, state, events, transactions };
};

// The seed helpers called directly (not through seed()) run in a fake
// transaction, as seed() would run them.
const inTx = (db, work) => db.prisma.$transaction(work);

const ENV = {
  SEED_ADMIN_EMAIL: "  Owner@Shop.COM ",
  SEED_ADMIN_PASSWORD: "a-long-owner-password",
  SEED_ADMIN_NAME: "Diane",
};
const DEMO_ENV = { ...ENV, SEED_DEMO_DATA: "true" };

const quiet = () => {};

// ---- roles and the first admin ---------------------------------------------

test("an empty database gets the three roles and the first ADMIN", async () => {
  const { prisma, state } = fakeDb();
  const logs = [];

  await seed(prisma, ENV, (line) => logs.push(line));

  assert.deepEqual(
    state.roles.map((r) => r.name),
    ROLES.map((r) => r.name),
  );
  assert.equal(state.users.length, 1);
  const [admin] = state.users;
  assert.equal(admin.email, "owner@shop.com");
  assert.equal(admin.name, "Diane");
  assert.equal(admin.role_id, state.roles.find((r) => r.name === "ADMIN").id);
  assert.equal(admin.mustChangePassword, false);
  assert.equal(bcrypt.getRounds(admin.password), 12);
  assert.ok(await bcrypt.compare(ENV.SEED_ADMIN_PASSWORD, admin.password));

  // The password is never printed.
  assert.ok(!logs.join("\n").includes(ENV.SEED_ADMIN_PASSWORD));
});

test("running the seed again changes nothing", async () => {
  const { prisma, state } = fakeDb();
  await seed(prisma, ENV, quiet);
  const snapshot = JSON.stringify(state);

  await seed(
    prisma,
    { ...ENV, SEED_ADMIN_PASSWORD: "a-different-password" },
    quiet,
  );
  assert.equal(JSON.stringify(state), snapshot);
});

test("no admin is created when the env variables are not set", async () => {
  const { prisma, state } = fakeDb();

  const result = await seed(prisma, {}, quiet);
  assert.equal(state.roles.length, 3);
  assert.equal(state.users.length, 0);
  assert.equal(result.admin, "skipped-no-env");
});

test("no second admin if one already exists; an existing email is never touched", async () => {
  const existingAdmin = fakeDb({
    roles: [{ id: 1, name: "ADMIN" }],
    users: [{ id: 1, email: "boss@shop.com", role_id: 1 }],
  });
  assert.equal(
    await seedFirstAdmin(existingAdmin.prisma, ENV, quiet),
    "skipped-admin-exists",
  );
  assert.equal(existingAdmin.state.users.length, 1);

  const emailTaken = fakeDb({
    roles: [{ id: 1, name: "ADMIN" }],
    users: [{ id: 1, email: "owner@shop.com", role_id: 3, password: "old" }],
  });
  assert.equal(
    await seedFirstAdmin(emailTaken.prisma, ENV, quiet),
    "skipped-email-taken",
  );
  assert.deepEqual(emailTaken.state.users, [
    { id: 1, email: "owner@shop.com", role_id: 3, password: "old" },
  ]);
});

test("bad first-admin settings stop the seed with a clear message", async () => {
  const cases = [
    [{ ...ENV, SEED_ADMIN_PASSWORD: "short" }, /at least 12 characters/],
    [{ ...ENV, SEED_ADMIN_EMAIL: "not-an-email" }, /not a valid email/],
    [{ SEED_ADMIN_PASSWORD: "a-long-owner-password" }, /SEED_ADMIN_EMAIL/],
  ];

  for (const [env, message] of cases) {
    const { prisma, state } = fakeDb({ roles: [{ id: 1, name: "ADMIN" }] });
    await assert.rejects(seedFirstAdmin(prisma, env, quiet), message);
    assert.equal(state.users.length, 0);
  }
});

test("bad settings stop the whole seed before it writes anything", async () => {
  for (const env of [
    { ...ENV, SEED_ADMIN_PASSWORD: "short" },
    { SEED_DEMO_DATA: "yes" },
    { SEED_DEMO_DATA: "TRUE" },
  ]) {
    const db = fakeDb();
    await assert.rejects(seed(db.prisma, env, quiet), /Invalid/);
    assert.deepEqual(db.events, [], `nothing written for ${JSON.stringify(env)}`);
    assert.equal(db.transactions.length, 0);
  }
});

// ---- lock and transaction ---------------------------------------------------

test("the whole seed is one transaction that takes the seed lock first", async () => {
  const db = fakeDb();
  await seed(db.prisma, DEMO_ENV, quiet);

  assert.equal(db.transactions.length, 1);
  assert.ok(db.transactions[0].timeout >= 30_000, "room to wait for the lock");
  assert.match(db.events[0], /pg_advisory_xact_lock\(\d+\)/);
  assert.equal(
    db.events.filter((e) => e.includes("pg_advisory_xact_lock")).length,
    1,
  );
});

// ---- demo data --------------------------------------------------------------

test("SEED_DEMO_DATA is read strictly: only 'true' turns demo data on", () => {
  assert.equal(readDemoSettings({}).enabled, false);
  assert.equal(readDemoSettings({ SEED_DEMO_DATA: "" }).enabled, false);
  assert.equal(readDemoSettings({ SEED_DEMO_DATA: "false" }).enabled, false);
  assert.equal(readDemoSettings({ SEED_DEMO_DATA: "true" }).enabled, true);
  assert.throws(
    () => readDemoSettings({ SEED_DEMO_DATA: "1" }),
    /SEED_DEMO_DATA must be true or false/,
  );
  assert.equal(
    readDemoSettings({ SEED_DEMO_DATA: "true", NODE_ENV: "production" })
      .production,
    true,
  );
});

test("with SEED_DEMO_DATA=true the demo categories, suppliers, products and opening stock are created", async () => {
  const { prisma, state } = fakeDb();
  const result = await seed(prisma, DEMO_ENV, quiet);

  assert.deepEqual(result.demo, {
    categories: DEMO_DATA.categories.length,
    suppliers: DEMO_DATA.suppliers.length,
    products: DEMO_DATA.products.length,
  });
  assert.deepEqual(
    state.categories.map((c) => c.name),
    DEMO_DATA.categories.map((c) => c.name),
  );
  assert.deepEqual(
    state.suppliers.map((s) => s.name),
    DEMO_DATA.suppliers.map((s) => s.name),
  );
  assert.deepEqual(
    state.products.map((p) => p.sku),
    DEMO_DATA.products.map((p) => p.sku),
  );

  for (const demo of DEMO_DATA.products) {
    const product = state.products.find((p) => p.sku === demo.sku);
    assert.ok(product.sku.startsWith(DEMO_SKU_PREFIX));
    assert.equal(
      product.category_id,
      state.categories.find((c) => c.name === demo.category).id,
    );
    assert.equal(product.cost_price, demo.cost_price);
    assert.equal(product.selling_price, demo.selling_price);

    const stock = state.inventory.filter((i) => i.productId === product.id);
    const moves = state.inventoryMovements.filter(
      (m) => m.productId === product.id,
    );
    if (demo.openingStock > 0) {
      assert.deepEqual(stock.map((i) => i.quantity), [demo.openingStock]);
      assert.equal(moves.length, 1);
      assert.equal(moves[0].type, "IN");
      assert.equal(moves[0].quantity, demo.openingStock);
      assert.equal(moves[0].reference, OPENING_STOCK_REFERENCE);
      // Nobody moved this stock in the app.
      assert.equal(moves[0].userId, undefined);
    } else {
      assert.equal(stock.length, 0);
      assert.equal(moves.length, 0);
    }
  }

  // Demo users are never created: only the first admin exists.
  assert.equal(state.users.length, 1);
});

test("no demo data when SEED_DEMO_DATA is not set or is false", async () => {
  for (const env of [ENV, { ...ENV, SEED_DEMO_DATA: "false" }, {}]) {
    const { prisma, state } = fakeDb();
    const result = await seed(prisma, env, quiet);
    assert.equal(result.demo, "skipped-disabled");
    assert.equal(state.categories.length, 0);
    assert.equal(state.suppliers.length, 0);
    assert.equal(state.products.length, 0);
    assert.equal(state.inventory.length, 0);
    assert.equal(state.inventoryMovements.length, 0);
  }
});

test("demo data is never created in production, even with SEED_DEMO_DATA=true", async () => {
  const { prisma, state } = fakeDb();
  const logs = [];
  const result = await seed(
    prisma,
    { ...DEMO_ENV, NODE_ENV: "production" },
    (line) => logs.push(line),
  );

  assert.equal(result.demo, "skipped-production");
  assert.equal(state.products.length, 0);
  assert.equal(state.categories.length, 0);
  assert.equal(state.suppliers.length, 0);
  assert.equal(state.inventoryMovements.length, 0);
  assert.match(logs.join("\n"), /NODE_ENV=production/);
  // Roles and the first admin are still created in production.
  assert.equal(state.roles.length, 3);
  assert.equal(result.admin, "created");
});

test("running the seed with demo data twice creates nothing the second time", async () => {
  const { prisma, state, events } = fakeDb();
  await seed(prisma, DEMO_ENV, quiet);
  const snapshot = JSON.stringify(state);
  const writes = events.length;

  const second = await seed(prisma, DEMO_ENV, quiet);
  assert.equal(JSON.stringify(state), snapshot);
  assert.deepEqual(second.demo, { categories: 0, suppliers: 0, products: 0 });
  // The second run only took the lock: no create at all.
  assert.deepEqual(events.slice(writes).filter((e) => e.endsWith(".create")), []);
});

test("existing records are reused and never changed, and their stock is never touched", async () => {
  const sold = DEMO_DATA.products[0];
  const db = fakeDb({
    categories: [{ id: 1, name: "Demo Beverages", description: "edited" }],
    suppliers: [{ id: 1, name: DEMO_DATA.suppliers[0].name, phone: "edited" }],
    // The shop changed the price and sold most of the stock.
    products: [{ id: 1, sku: sold.sku, name: "edited", selling_price: "999.00" }],
    inventory: [{ id: 1, productId: 1, quantity: 3 }],
    inventoryMovements: [
      { id: 1, productId: 1, quantity: sold.openingStock, type: "IN", reference: OPENING_STOCK_REFERENCE },
      { id: 2, productId: 1, quantity: sold.openingStock - 3, type: "OUT" },
    ],
  });

  const result = await inTx(db, (tx) =>
    seedDemoData(tx, { enabled: true, production: false }, quiet),
  );

  assert.deepEqual(result, {
    categories: DEMO_DATA.categories.length - 1,
    suppliers: DEMO_DATA.suppliers.length - 1,
    products: DEMO_DATA.products.length - 1,
  });
  // Nothing that existed was changed.
  assert.deepEqual(db.state.categories[0], { id: 1, name: "Demo Beverages", description: "edited" });
  assert.deepEqual(db.state.suppliers[0], { id: 1, name: DEMO_DATA.suppliers[0].name, phone: "edited" });
  assert.deepEqual(db.state.products[0], { id: 1, sku: sold.sku, name: "edited", selling_price: "999.00" });
  // Its stock was not reset and it got no second opening stock.
  assert.deepEqual(db.state.inventory.filter((i) => i.productId === 1), [
    { id: 1, productId: 1, quantity: 3 },
  ]);
  assert.equal(db.state.inventoryMovements.filter((m) => m.productId === 1).length, 2);
  // One supplier name, one row.
  for (const supplier of DEMO_DATA.suppliers) {
    assert.equal(db.state.suppliers.filter((s) => s.name === supplier.name).length, 1);
  }
});

test("a failure part-way through rolls the whole seed back", async () => {
  // The opening stock of the fourth product cannot be written.
  const failing = DEMO_DATA.products[3].sku;
  const db = fakeDb({
    failOn: (table, data, state) =>
      table === "inventoryMovement" &&
      state.products.find((p) => p.id === data.productId)?.sku === failing,
  });

  await assert.rejects(seed(db.prisma, DEMO_ENV, quiet), /failed on purpose/);

  // Nothing from that run is left: no half-made products, no stock without
  // its movement, and not even the roles or the admin.
  for (const [table, rows] of Object.entries(db.state)) {
    assert.deepEqual(rows, [], `${table} is empty`);
  }
});

test("a demo product whose SKU does not start with DEMO- is refused", async () => {
  const db = fakeDb();
  const data = {
    categories: [],
    suppliers: [],
    products: [{ sku: "REAL-1", name: "x", category: null, openingStock: 1 }],
  };
  await assert.rejects(
    seed(db.prisma, { SEED_DEMO_DATA: "true" }, quiet, { demoData: data }),
    /must start with DEMO-/,
  );
  assert.equal(db.state.products.length, 0);
});

test("every built-in demo record is clearly demo data", () => {
  for (const category of DEMO_DATA.categories) {
    assert.match(category.name, /^Demo /);
  }
  for (const supplier of DEMO_DATA.suppliers) {
    assert.match(supplier.name, /^Demo /);
    // .example is a reserved domain: no real mailbox gets demo emails.
    assert.match(supplier.email, /\.example$/);
  }
  const skus = DEMO_DATA.products.map((p) => p.sku);
  assert.equal(new Set(skus).size, skus.length, "SKUs are unique");
  for (const product of DEMO_DATA.products) {
    assert.ok(product.sku.startsWith(DEMO_SKU_PREFIX));
    assert.ok(DEMO_DATA.categories.some((c) => c.name === product.category));
    assert.match(product.cost_price, /^\d+\.\d{2}$/);
    assert.match(product.selling_price, /^\d+\.\d{2}$/);
    assert.ok(Number(product.selling_price) >= Number(product.cost_price));
    assert.ok(Number.isInteger(product.openingStock) && product.openingStock >= 0);
  }
});
