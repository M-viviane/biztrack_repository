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
// It only adds rows (with a random tag), never deletes anything. Each test
// seeds its OWN new business (SEED_BUSINESS_ID) and counts only that
// business, so it does not depend on, or disturb, other data in the database
// (test/tenancy.db.test.js may run at the same time).

const { test, before } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
  seed,
  DEMO_DATA,
  OPENING_STOCK_REFERENCE,
  DEFAULT_BUSINESS_NAME,
} = require("../prisma/seed");
const {
  runAsSystem,
  runWithBusiness,
} = require("../src/config/tenantContext");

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

// The same client the app uses: PrismaPg + the business-scope extension.
// Loaded only when the tests run: without a database the generated client
// may not exist (npm ci does not generate it).
const newClient = () => {
  const { PrismaClient, Prisma } = require("@prisma/client");
  const { PrismaPg } = require("@prisma/adapter-pg");
  const { businessScopeExtension } = require("../src/config/tenantExtension");
  return new PrismaClient({
    adapter: new PrismaPg({ connectionString: url }),
  }).$extends(businessScopeExtension(Prisma));
};

// Before any test writes: the server must confirm it is the test database.
// If this fails, every test in the file fails without writing anything.
before(async () => {
  if (skip) return;
  const prisma = newClient();
  try {
    await assertConnectedDatabase(
      prismaCurrentDatabase(prisma),
      expectedDatabase,
    );
  } finally {
    await prisma.$disconnect();
  }
});

const quiet = () => {};
const randomTag = () => crypto.randomBytes(4).toString("hex").toUpperCase();

// A new, empty business for one test.
const newBusiness = (prisma) =>
  prisma.business.create({ data: { name: `seed.db.test ${randomTag()}` } });

const envFor = (business, extra) => ({
  SEED_BUSINESS_ID: String(business.id),
  NODE_ENV: "test",
  ...extra,
});

// A demo data set only this test run uses.
const taggedDemo = (products = 2) => {
  const tag = randomTag();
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

// Counts inside one business (the extension adds the business filter).
const inBusiness = (business, work) => runWithBusiness(business.id, work);

const tagged = (prisma, business, tag) =>
  inBusiness(business, async () => ({
    categories: await prisma.category.count({ where: { name: `Demo Test ${tag}` } }),
    suppliers: await prisma.supplier.count({ where: { name: `Demo Test Supplier ${tag}` } }),
    products: await prisma.product.count({ where: { sku: { startsWith: `DEMO-T${tag}-` } } }),
    inventory: await prisma.inventory.count({
      where: { product: { sku: { startsWith: `DEMO-T${tag}-` } } },
    }),
    movements: await prisma.inventoryMovement.count({
      where: { product: { sku: { startsWith: `DEMO-T${tag}-` } } },
    }),
  }));

const NOTHING = { categories: 0, suppliers: 0, products: 0, inventory: 0, movements: 0 };

const tableCounts = (prisma, business) =>
  inBusiness(business, async () => ({
    users: await prisma.user.count(),
    admins: await prisma.user.count({ where: { roles: { name: "ADMIN" } } }),
    categories: await prisma.category.count(),
    suppliers: await prisma.supplier.count(),
    products: await prisma.product.count(),
    inventory: await prisma.inventory.count(),
    movements: await prisma.inventoryMovement.count(),
    auditLogs: await prisma.auditLog.count(),
  }));

test("the real seed run twice: everything once, nothing more the second time, no audit rows", { skip }, async () => {
  const prisma = newClient();
  try {
    const business = await newBusiness(prisma);
    const env = envFor(business, {
      SEED_ADMIN_EMAIL: `seed-db-test-${randomTag().toLowerCase()}@example.com`,
      SEED_ADMIN_PASSWORD: crypto.randomBytes(18).toString("base64url"),
      SEED_DEMO_DATA: "true",
    });
    // Only a business the seed itself would make (its default name): other
    // test files create businesses at the same time, so a total would race.
    const seedBusinesses = () =>
      prisma.business.count({ where: { name: DEFAULT_BUSINESS_NAME } });
    const businessesBefore = await seedBusinesses();

    const first = await seed(prisma, env, quiet);
    const afterFirst = await tableCounts(prisma, business);
    const second = await seed(prisma, env, quiet);
    const afterSecond = await tableCounts(prisma, business);

    assert.equal(first.businessId, business.id);
    assert.equal(first.admin, "created");
    assert.equal(second.admin, "skipped-admin-exists");
    assert.deepEqual(afterSecond, afterFirst, "the second run created nothing");
    assert.equal(await seedBusinesses(), businessesBefore, "no new business");
    assert.equal(afterFirst.auditLogs, 0, "the seed writes no audit rows");
    assert.equal(afterFirst.admins, 1);
    assert.equal(afterFirst.users, 1, "no demo users");

    for (const role of ["ADMIN", "MANAGER", "STAFF"]) {
      assert.equal(await prisma.role.count({ where: { name: role } }), 1);
    }

    await inBusiness(business, async () => {
      for (const demo of DEMO_DATA.products) {
        const product = await prisma.product.findFirst({
          where: { sku: demo.sku },
          include: { inventory: true, inventoryMovements: true },
        });
        assert.ok(product, `${demo.sku} exists`);
        assert.equal(product.businessId, business.id);
        const opening = product.inventoryMovements.filter(
          (m) => m.reference === OPENING_STOCK_REFERENCE,
        );
        assert.equal(opening.length, demo.openingStock > 0 ? 1 : 0, demo.sku);
        if (demo.openingStock > 0) {
          assert.equal(opening[0].quantity, demo.openingStock);
          assert.equal(opening[0].type, "IN");
          assert.equal(opening[0].userId, null);
          assert.equal(opening[0].businessId, business.id);
          assert.equal(product.inventory.businessId, business.id);
        }
      }
      for (const supplier of DEMO_DATA.suppliers) {
        assert.equal(await prisma.supplier.count({ where: { name: supplier.name } }), 1);
      }
    });
  } finally {
    await prisma.$disconnect();
  }
});

test("the same demo SKUs are seeded in two businesses, each its own rows", { skip }, async () => {
  const prisma = newClient();
  try {
    const { tag, data } = taggedDemo(2);
    const a = await newBusiness(prisma);
    const b = await newBusiness(prisma);

    await seed(prisma, envFor(a, { SEED_DEMO_DATA: "true" }), quiet, { demoData: data });
    await seed(prisma, envFor(b, { SEED_DEMO_DATA: "true" }), quiet, { demoData: data });

    const expected = { categories: 1, suppliers: 1, products: 2, inventory: 2, movements: 2 };
    assert.deepEqual(await tagged(prisma, a, tag), expected);
    assert.deepEqual(await tagged(prisma, b, tag), expected);

    const owners = await runAsSystem("test: check owners", () =>
      prisma.product.findMany({
        where: { sku: `DEMO-T${tag}-1` },
        select: { businessId: true },
        orderBy: { businessId: "asc" },
      }),
    );
    assert.deepEqual(owners.map((p) => p.businessId), [a.id, b.id]);
  } finally {
    await prisma.$disconnect();
  }
});

test("four seeds at the same moment create every record exactly once", { skip }, async () => {
  const { tag, data } = taggedDemo(3);
  const clients = Array.from({ length: 4 }, newClient);
  try {
    const business = await newBusiness(clients[0]);
    const results = await Promise.allSettled(
      clients.map((client) =>
        seed(client, envFor(business, { SEED_DEMO_DATA: "true" }), quiet, {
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

    assert.deepEqual(await tagged(clients[0], business, tag), {
      categories: 1,
      suppliers: 1,
      products: 3,
      inventory: 3,
      movements: 3,
    });
    const stock = await inBusiness(business, () =>
      clients[0].inventory.findMany({
        where: { product: { sku: { startsWith: `DEMO-T${tag}-` } } },
        orderBy: { productId: "asc" },
      }),
    );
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
    const business = await newBusiness(prisma);
    await assert.rejects(
      seed(prisma, envFor(business, { SEED_DEMO_DATA: "true" }), quiet, {
        demoData: data,
      }),
    );
    assert.deepEqual(await tagged(prisma, business, tag), NOTHING);
  } finally {
    await prisma.$disconnect();
  }
});

test("no demo rows when SEED_DEMO_DATA is not true, or in production", { skip }, async () => {
  const prisma = newClient();
  try {
    const business = await newBusiness(prisma);
    for (const extra of [
      {},
      { SEED_DEMO_DATA: "false" },
      { SEED_DEMO_DATA: "true", NODE_ENV: "production" },
    ]) {
      const { tag, data } = taggedDemo(1);
      await seed(prisma, envFor(business, extra), quiet, { demoData: data });
      assert.deepEqual(await tagged(prisma, business, tag), NOTHING, JSON.stringify(extra));
    }
  } finally {
    await prisma.$disconnect();
  }
});
