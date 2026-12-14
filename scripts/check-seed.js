// Checks what `npm run db:seed` left in the database (DATABASE_URL).
// Read-only: it never writes.
//
//   npm run db:check-seed                       # always-true rules only
//   npm run db:check-seed -- --expect-admin --expect-demo --expect-no-audit
//
// It prints a summary (row counts, no personal data) that does not change
// when nothing changed, so CI can save it after one seed, seed again, and
// diff the two: any difference means the second seed created something.
//
// It checks the business the seed uses (SEED_BUSINESS_ID, or the only
// business: see prisma/seed.js); every count below is for that business.
//
// Always checked:
// - the ADMIN, MANAGER and STAFF roles exist exactly once
// - no demo supplier name appears twice in the business
// - every DEMO- product has at most one opening-stock movement
// Flags:
//   --expect-admin     the business exists and has exactly one ADMIN user
//   --expect-demo      every built-in demo record exists, each demo product
//                      with stock has exactly one opening-stock movement
//   --expect-no-demo   no built-in demo record exists
//   --expect-no-audit  audit_logs is empty (true right after a fresh seed)
//
// Exits 1 and lists the problems if a check fails.

require("dotenv").config({ quiet: true });

const {
  ROLES,
  DEMO_DATA,
  DEMO_SKU_PREFIX,
  OPENING_STOCK_REFERENCE,
  readBusinessSettings,
  findSeedBusiness,
} = require("../prisma/seed");
const {
  runAsSystem,
  runWithBusiness,
} = require("../src/config/tenantContext");

const FLAGS = new Set([
  "--expect-admin",
  "--expect-demo",
  "--expect-no-demo",
  "--expect-no-audit",
]);

const args = process.argv.slice(2);
const unknown = args.filter((arg) => !FLAGS.has(arg));
if (unknown.length > 0) {
  console.error(`Unknown option(s): ${unknown.join(", ")}`);
  process.exit(2);
}
const has = (flag) => args.includes(flag);
if (has("--expect-demo") && has("--expect-no-demo")) {
  console.error("Use --expect-demo or --expect-no-demo, not both");
  process.exit(2);
}

// The rows of one business: every query below runs as that business.
const checkBusiness = async (prisma, problems) => {
  const admins = await prisma.user.count({ where: { roles: { name: "ADMIN" } } });
  if (has("--expect-admin") && admins !== 1) {
    problems.push(`expected exactly 1 ADMIN user, found ${admins}`);
  }

  const demoCategoryNames = DEMO_DATA.categories.map((c) => c.name);
  const demoSupplierNames = DEMO_DATA.suppliers.map((s) => s.name);
  const demoSkus = DEMO_DATA.products.map((p) => p.sku);

  const categories = await prisma.category.findMany({
    where: { name: { in: demoCategoryNames } },
    select: { name: true },
  });
  const suppliers = await prisma.supplier.groupBy({
    by: ["name"],
    where: { name: { in: demoSupplierNames } },
    _count: { _all: true },
  });
  for (const row of suppliers) {
    if (row._count._all > 1) {
      problems.push(`supplier "${row.name}" exists ${row._count._all} times`);
    }
  }

  const demoProducts = await prisma.product.findMany({
    where: { sku: { startsWith: DEMO_SKU_PREFIX } },
    select: {
      sku: true,
      inventory: { select: { quantity: true } },
      inventoryMovements: {
        where: { reference: OPENING_STOCK_REFERENCE },
        select: { quantity: true },
      },
    },
    orderBy: { sku: "asc" },
  });
  for (const product of demoProducts) {
    if (product.inventoryMovements.length > 1) {
      problems.push(
        `${product.sku} has ${product.inventoryMovements.length} opening-stock movements`,
      );
    }
  }

  const builtIn = demoProducts.filter((p) => demoSkus.includes(p.sku));
  const demoFound =
    categories.length + suppliers.length + builtIn.length;

  if (has("--expect-demo")) {
    for (const name of demoCategoryNames) {
      if (!categories.some((c) => c.name === name)) {
        problems.push(`demo category "${name}" is missing`);
      }
    }
    for (const name of demoSupplierNames) {
      if (!suppliers.some((s) => s.name === name)) {
        problems.push(`demo supplier "${name}" is missing`);
      }
    }
    for (const demo of DEMO_DATA.products) {
      const product = builtIn.find((p) => p.sku === demo.sku);
      if (!product) {
        problems.push(`demo product ${demo.sku} is missing`);
        continue;
      }
      const expected = demo.openingStock > 0 ? 1 : 0;
      if (product.inventoryMovements.length !== expected) {
        problems.push(
          `${demo.sku}: expected ${expected} opening-stock movement, found ${product.inventoryMovements.length}`,
        );
      }
    }
  }
  if (has("--expect-no-demo") && demoFound > 0) {
    problems.push(`expected no demo data, found ${demoFound} demo record(s)`);
  }

  const auditLogs = await prisma.auditLog.count();

  return {
    counts: {
      users: await prisma.user.count(),
      admins,
      categories: await prisma.category.count(),
      suppliers: await prisma.supplier.count(),
      products: await prisma.product.count(),
      inventory: await prisma.inventory.count(),
      inventoryMovements: await prisma.inventoryMovement.count(),
      auditLogs,
    },
    demoProducts: demoProducts.map((p) => ({
      sku: p.sku,
      stock: p.inventory?.quantity ?? 0,
      openingStockMovements: p.inventoryMovements.length,
    })),
  };
};

const check = async (prisma) => {
  const problems = [];

  const roleRows = await prisma.role.groupBy({
    by: ["name"],
    _count: { _all: true },
  });
  const roleCount = (name) =>
    roleRows.find((r) => r.name === name)?._count._all ?? 0;
  for (const { name } of ROLES) {
    if (roleCount(name) !== 1) {
      problems.push(`role ${name}: expected 1 row, found ${roleCount(name)}`);
    }
  }

  const business = await findSeedBusiness(
    prisma,
    readBusinessSettings(process.env),
  );
  const businesses = await prisma.business.count();

  let details = null;
  if (business) {
    details = await runWithBusiness(business.id, () =>
      checkBusiness(prisma, problems),
    );
  } else if (
    has("--expect-admin") ||
    has("--expect-demo") ||
    has("--expect-no-audit")
  ) {
    problems.push("no business to check: the seed has not created one");
  }

  // Audit rows of any business: right after a fresh seed there are none.
  const allAuditLogs = await runAsSystem("check-seed: count audit rows", () =>
    prisma.auditLog.count(),
  );
  if (has("--expect-no-audit") && allAuditLogs !== 0) {
    problems.push(`expected no audit rows after seeding, found ${allAuditLogs}`);
  }

  const summary = {
    roles: Object.fromEntries(ROLES.map(({ name }) => [name, roleCount(name)])),
    businesses,
    business: business ? { id: business.id, name: business.name } : null,
    ...(details ?? { counts: null, demoProducts: [] }),
  };

  return { summary, problems };
};

const prisma = require("../src/config/prisma");

// stdout carries only the JSON summary (CI diffs it); status messages go to
// stderr so they never end up in that file.
check(prisma)
  .then(({ summary, problems }) => {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    if (problems.length > 0) {
      console.error(`Seed check FAILED:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
      process.exitCode = 1;
    } else {
      console.error("Seed check passed");
    }
  })
  .catch((error) => {
    console.error("Seed check could not run:", error.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
