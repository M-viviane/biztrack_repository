// prisma/seed.js on REAL PostgreSQL: the advisory lock, the rollback, the
// CHECK constraints and the unique keys are only real on a real database.
//
// Runs only when SEED_TEST_DATABASE_URL is set, and only on a database whose
// name ends with _test (so it can never touch a development or production
// database). The database must already be migrated: npm run db:migrate.
// CI runs it in the "Fresh database setup" job.
//
//   SEED_TEST_DATABASE_URL=postgresql://USER:PASSWORD@localhost:5432/biztrack_seed_test \
//     node --test test/seed.db.test.js
//
// It only adds rows (with a random tag), never deletes anything.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
  seed,
  DEMO_DATA,
  OPENING_STOCK_REFERENCE,
} = require("../prisma/seed");

const url = process.env.SEED_TEST_DATABASE_URL;

const databaseName = (connectionString) =>
  decodeURIComponent(new URL(connectionString).pathname.replace(/^\//, ""));

if (url && !databaseName(url).endsWith("_test")) {
  throw new Error(
    "SEED_TEST_DATABASE_URL must point to a database whose name ends with _test",
  );
}

const skip = url ? false : "SEED_TEST_DATABASE_URL is not set";

// Loaded only when the tests run: without a database the generated client
// may not exist (npm ci does not generate it).
const newClient = () => {
  const { PrismaClient } = require("@prisma/client");
  const { PrismaPg } = require("@prisma/adapter-pg");
  return new PrismaClient({
    adapter: new PrismaPg({ connectionString: url }),
  });
};

const quiet = () => {};

// A demo data set only this test run uses, so the tests do not depend on
// what is already in the database.
const taggedDemo = (products = 2) => {
  const tag = crypto.randomBytes(4).toString("hex").toUpperCase();
  return {
    tag,
    data: {
      categories: [{ name: `Demo Test ${tag}`, description: "seed.db.test" }],
      suppliers: [{ name: `Demo Test Supplier ${tag}` }],
      products: Array.from({ length: products }, (_, i) => ({
        sku: `DEMO-T${tag}-${i + 1}`,
        name: `Test product ${i + 1}`,
        category: `Demo Test ${tag}`,
        cost_price: "100.00",
        selling_price: "150.00",
        unit: "piece",
        openingStock: 10 + i,
      })),
    },
  };
};

const tagged = async (prisma, tag) => ({
  categories: await prisma.category.count({ where: { name: `Demo Test ${tag}` } }),
  suppliers: await prisma.supplier.count({ where: { name: `Demo Test Supplier ${tag}` } }),
  products: await prisma.product.count({ where: { sku: { startsWith: `DEMO-T${tag}-` } } }),
  inventory: await prisma.inventory.count({
    where: { product: { sku: { startsWith: `DEMO-T${tag}-` } } },
  }),
  movements: await prisma.inventoryMovement.count({
    where: { product: { sku: { startsWith: `DEMO-T${tag}-` } } },
  }),
});

const NOTHING = { categories: 0, suppliers: 0, products: 0, inventory: 0, movements: 0 };

const tableCounts = async (prisma) => ({
  roles: await prisma.role.count(),
  users: await prisma.user.count(),
  admins: await prisma.user.count({ where: { roles: { name: "ADMIN" } } }),
  categories: await prisma.category.count(),
  suppliers: await prisma.supplier.count(),
  products: await prisma.product.count(),
  inventory: await prisma.inventory.count(),
  movements: await prisma.inventoryMovement.count(),
  auditLogs: await prisma.auditLog.count(),
});

test("the real seed run twice: everything once, nothing more the second time, no audit rows", { skip }, async () => {
  const prisma = newClient();
  try {
    const env = {
      SEED_ADMIN_EMAIL: "seed-db-test-admin@example.com",
      SEED_ADMIN_PASSWORD: crypto.randomBytes(18).toString("base64url"),
      SEED_DEMO_DATA: "true",
      NODE_ENV: "test",
    };
    const before = await tableCounts(prisma);
    await seed(prisma, env, quiet);
    const afterFirst = await tableCounts(prisma);
    await seed(prisma, env, quiet);
    const afterSecond = await tableCounts(prisma);

    assert.deepEqual(afterSecond, afterFirst, "the second run created nothing");
    assert.equal(afterFirst.auditLogs, before.auditLogs, "the seed writes no audit rows");

    for (const role of ["ADMIN", "MANAGER", "STAFF"]) {
      assert.equal(await prisma.role.count({ where: { name: role } }), 1);
    }
    assert.ok(afterFirst.admins >= 1);
    assert.ok(afterFirst.admins <= Math.max(before.admins, 1), "no extra admin");

    for (const demo of DEMO_DATA.products) {
      const product = await prisma.product.findUnique({
        where: { sku: demo.sku },
        include: { inventory: true, inventoryMovements: true },
      });
      assert.ok(product, `${demo.sku} exists`);
      const opening = product.inventoryMovements.filter(
        (m) => m.reference === OPENING_STOCK_REFERENCE,
      );
      assert.equal(opening.length, demo.openingStock > 0 ? 1 : 0, demo.sku);
      if (demo.openingStock > 0) {
        assert.equal(opening[0].quantity, demo.openingStock);
        assert.equal(opening[0].type, "IN");
        assert.equal(opening[0].userId, null);
        assert.ok(product.inventory, `${demo.sku} has stock`);
      }
    }
    for (const supplier of DEMO_DATA.suppliers) {
      assert.equal(await prisma.supplier.count({ where: { name: supplier.name } }), 1);
    }
  } finally {
    await prisma.$disconnect();
  }
});

test("four seeds at the same moment create every record exactly once", { skip }, async () => {
  const { tag, data } = taggedDemo(3);
  const clients = Array.from({ length: 4 }, newClient);
  try {
    const results = await Promise.allSettled(
      clients.map((client) =>
        seed(client, { SEED_DEMO_DATA: "true", NODE_ENV: "test" }, quiet, {
          demoData: data,
        }),
      ),
    );
    for (const result of results) {
      assert.equal(result.status, "fulfilled", String(result.reason?.message));
    }
    // Exactly one run created the rows; the others found them.
    const creators = results.filter((r) => r.value.demo.products > 0);
    assert.equal(creators.length, 1);

    assert.deepEqual(await tagged(clients[0], tag), {
      categories: 1,
      suppliers: 1,
      products: 3,
      inventory: 3,
      movements: 3,
    });
    const stock = await clients[0].inventory.findMany({
      where: { product: { sku: { startsWith: `DEMO-T${tag}-` } } },
      orderBy: { productId: "asc" },
    });
    assert.deepEqual(stock.map((s) => s.quantity), [10, 11, 12]);
  } finally {
    await Promise.all(clients.map((c) => c.$disconnect()));
  }
});

test("a database error part-way through leaves none of the demo rows behind", { skip }, async () => {
  const { tag, data } = taggedDemo(2);
  // A negative price breaks the database CHECK on the second product, after
  // the category, the supplier and the first product (with stock) are made.
  data.products[1].cost_price = "-1.00";
  const prisma = newClient();
  try {
    await assert.rejects(
      seed(prisma, { SEED_DEMO_DATA: "true", NODE_ENV: "test" }, quiet, {
        demoData: data,
      }),
    );
    assert.deepEqual(await tagged(prisma, tag), NOTHING);
  } finally {
    await prisma.$disconnect();
  }
});

test("no demo rows when SEED_DEMO_DATA is not true, or in production", { skip }, async () => {
  const prisma = newClient();
  try {
    for (const env of [
      { NODE_ENV: "test" },
      { SEED_DEMO_DATA: "false", NODE_ENV: "test" },
      { SEED_DEMO_DATA: "true", NODE_ENV: "production" },
    ]) {
      const { tag, data } = taggedDemo(1);
      await seed(prisma, env, quiet, { demoData: data });
      assert.deepEqual(await tagged(prisma, tag), NOTHING, JSON.stringify(env));
    }
  } finally {
    await prisma.$disconnect();
  }
});
