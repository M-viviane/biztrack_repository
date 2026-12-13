// Fills a new database with the data the app needs to work.
// Run: npm run db:seed   (Prisma runs this file; see prisma.config.ts)
// Decisions: docs/adr/0004-database-setup-and-seeding.md
//
// 1. Creates the ADMIN, MANAGER and STAFF roles.
// 2. Creates the FIRST ADMIN from environment variables (there is no public
//    sign-up, so this is how the business owner gets in):
//
//      SEED_ADMIN_EMAIL=owner@shop.com
//      SEED_ADMIN_PASSWORD=<at least 12 characters>
//      SEED_ADMIN_NAME=Owner            (optional)
//
//    Skipped if those are not set, or if an admin already exists. It never
//    changes an existing user. Remove SEED_ADMIN_PASSWORD from the
//    environment once the admin exists.
// 3. Only with SEED_DEMO_DATA=true, and never when NODE_ENV=production:
//    demo categories, suppliers and products (SKUs start with DEMO-) with
//    their opening stock. No demo users.
//
// Safe to run again: it only creates what is missing and never updates or
// deletes anything. The whole run is one transaction under a PostgreSQL
// advisory lock, so two runs at the same time cannot create duplicates, and
// a run that fails leaves nothing half-made.
//
// Seed rows get no audit-log rows: they are setup, not something a person
// did in the app (the audit log records who did what).

require("dotenv").config({ quiet: true });

const { z } = require("zod");

const { hashPassword } = require("../src/utils/password");

// The roles the app checks in roleMiddleware.
const ROLES = [
  { name: "ADMIN", description: "Full access, including users and settings" },
  { name: "MANAGER", description: "Runs the shop: stock, purchases, reports" },
  { name: "STAFF", description: "Day-to-day work: sales and stock lookups" },
];

// Every demo product SKU starts with this, so demo stock is easy to spot
// (and to leave out of real reports).
const DEMO_SKU_PREFIX = "DEMO-";

// The reference on the one IN movement that gives a demo product its
// opening stock. It has no user: nobody moved that stock in the app.
const OPENING_STOCK_REFERENCE = "SEED:OPENING-STOCK";

// Prices in RWF, as DECIMAL(12,2) strings (docs/adr/0001-money-as-decimal.md).
const DEMO_DATA = {
  categories: [
    { name: "Demo Beverages", description: "Demo data: drinks" },
    { name: "Demo Snacks", description: "Demo data: snacks" },
    { name: "Demo Household", description: "Demo data: household goods" },
  ],
  suppliers: [
    {
      name: "Demo Supplier: Kigali Wholesale",
      phone: "+250 700 000 001",
      email: "orders@kigali-wholesale.example",
      address: "Demo data, Kigali",
    },
    {
      name: "Demo Supplier: Hill Farms",
      phone: "+250 700 000 002",
      email: "sales@hill-farms.example",
      address: "Demo data, Musanze",
    },
  ],
  products: [
    {
      sku: "DEMO-WATER-500",
      name: "Mineral water 500 ml",
      category: "Demo Beverages",
      cost_price: "300.00",
      selling_price: "500.00",
      unit: "bottle",
      openingStock: 48,
    },
    {
      sku: "DEMO-JUICE-1L",
      name: "Passion juice 1 L",
      category: "Demo Beverages",
      cost_price: "1200.00",
      selling_price: "1800.00",
      unit: "bottle",
      openingStock: 24,
    },
    {
      sku: "DEMO-BISCUIT-200",
      name: "Biscuits 200 g",
      category: "Demo Snacks",
      cost_price: "450.00",
      selling_price: "700.00",
      unit: "pack",
      openingStock: 36,
    },
    {
      sku: "DEMO-NUTS-250",
      name: "Roasted groundnuts 250 g",
      category: "Demo Snacks",
      cost_price: "800.00",
      selling_price: "1200.00",
      unit: "pack",
      openingStock: 20,
    },
    {
      sku: "DEMO-SOAP-BAR",
      name: "Bar soap",
      category: "Demo Household",
      cost_price: "350.00",
      selling_price: "600.00",
      unit: "piece",
      openingStock: 60,
    },
    {
      sku: "DEMO-CANDLE-6",
      name: "Candles, pack of 6",
      category: "Demo Household",
      cost_price: "900.00",
      selling_price: "1500.00",
      unit: "pack",
      openingStock: 0,
    },
  ],
};

// Any fixed number works; it only has to be the same for every seed run.
// pg_advisory_xact_lock is released when the seed transaction ends.
const takeSeedLock = (tx) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(7310225001)`;

// The seed waits up to this long for a run already holding the lock.
const SEED_TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 60_000 };

const adminEnvSchema = z.object({
  SEED_ADMIN_EMAIL: z
    .string()
    .trim()
    .toLowerCase()
    .email("SEED_ADMIN_EMAIL is not a valid email"),
  SEED_ADMIN_PASSWORD: z
    .string()
    .min(12, "SEED_ADMIN_PASSWORD must be at least 12 characters")
    .max(72, "SEED_ADMIN_PASSWORD must not exceed 72 characters"),
  SEED_ADMIN_NAME: z.string().trim().min(1).max(100).default("Owner"),
});

// Only the exact value "true" turns demo data on. An empty value counts as
// not set; anything else (a typo like "yes") stops the seed.
const demoEnvSchema = z.object({
  SEED_DEMO_DATA: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z
      .enum(["true", "false"], {
        error: "SEED_DEMO_DATA must be true or false",
      })
      .optional(),
  ),
});

const formatIssues = (error) =>
  error.issues
    .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
    .join("\n");

// null when no first-admin variables are set; throws when they are wrong.
const readAdminSettings = (env) => {
  if (!env.SEED_ADMIN_EMAIL && !env.SEED_ADMIN_PASSWORD) return null;

  const parsed = adminEnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(
      `Invalid first-admin settings:\n${formatIssues(parsed.error)}`,
    );
  }
  return {
    email: parsed.data.SEED_ADMIN_EMAIL,
    password: parsed.data.SEED_ADMIN_PASSWORD,
    name: parsed.data.SEED_ADMIN_NAME,
  };
};

const readDemoSettings = (env) => {
  const parsed = demoEnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid demo-data settings:\n${formatIssues(parsed.error)}`);
  }
  return {
    enabled: parsed.data.SEED_DEMO_DATA === "true",
    production: env.NODE_ENV === "production",
  };
};

const seedRoles = async (prisma, log = console.info) => {
  for (const role of ROLES) {
    const existing = await prisma.role.findUnique({
      where: { name: role.name },
    });

    if (existing) {
      log(`Role ${role.name} already exists`);
      continue;
    }

    // created_at defaults to now() in the database.
    await prisma.role.create({ data: role });
    log(`Created role ${role.name}`);
  }
};

// Returns what it did: "skipped-no-env" | "skipped-admin-exists" |
// "skipped-email-taken" | "created".
const seedFirstAdmin = async (
  prisma,
  env = process.env,
  log = console.info,
) => {
  const admin = readAdminSettings(env);
  if (!admin) {
    log("First admin: SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD not set, skipped");
    return "skipped-no-env";
  }

  const adminRole = await prisma.role.findUnique({ where: { name: "ADMIN" } });
  if (!adminRole) {
    throw new Error("The ADMIN role is missing: run the whole seed");
  }

  const existingAdmin = await prisma.user.findFirst({
    where: { role_id: adminRole.id },
  });
  if (existingAdmin) {
    log("First admin: an ADMIN already exists, skipped");
    return "skipped-admin-exists";
  }

  const sameEmail = await prisma.user.findUnique({
    where: { email: admin.email },
  });
  if (sameEmail) {
    log(
      `First admin: ${admin.email} is already used by another account, skipped`,
    );
    return "skipped-email-taken";
  }

  await prisma.user.create({
    data: {
      name: admin.name,
      email: admin.email,
      password: await hashPassword(admin.password),
      role_id: adminRole.id,
      mustChangePassword: false, // the owner chose this password
    },
  });
  log(`First admin: created ${admin.email}`);
  return "created";
};

// Creates the demo rows that are missing. Rows that already exist (same
// category name, supplier name or product SKU) are left exactly as they
// are, including their stock. Opening stock is added only together with
// the product it belongs to, so it can never be added twice.
// Returns "skipped-disabled" | "skipped-production" | { created counts }.
const seedDemoData = async (
  prisma,
  { enabled, production },
  log = console.info,
  data = DEMO_DATA,
) => {
  if (!enabled) {
    log("Demo data: SEED_DEMO_DATA is not true, skipped");
    return "skipped-disabled";
  }
  if (production) {
    log("Demo data: never created when NODE_ENV=production, skipped");
    return "skipped-production";
  }

  for (const product of data.products) {
    if (!product.sku.startsWith(DEMO_SKU_PREFIX)) {
      throw new Error(
        `Demo product SKU ${product.sku} must start with ${DEMO_SKU_PREFIX}`,
      );
    }
  }

  const created = { categories: 0, suppliers: 0, products: 0 };

  const categoryIds = new Map();
  for (const category of data.categories) {
    let row = await prisma.category.findUnique({
      where: { name: category.name },
    });
    if (!row) {
      row = await prisma.category.create({ data: category });
      created.categories += 1;
    }
    categoryIds.set(category.name, row.id);
  }

  // suppliers.name is not unique in the schema, so look it up by name.
  // That is safe here because every seed run holds the seed lock.
  for (const supplier of data.suppliers) {
    const existing = await prisma.supplier.findFirst({
      where: { name: supplier.name },
    });
    if (!existing) {
      await prisma.supplier.create({ data: supplier });
      created.suppliers += 1;
    }
  }

  for (const { category, openingStock, ...fields } of data.products) {
    const existing = await prisma.product.findUnique({
      where: { sku: fields.sku },
    });
    if (existing) continue;

    const product = await prisma.product.create({
      data: { ...fields, category_id: categoryIds.get(category) ?? null },
    });
    created.products += 1;

    if (openingStock > 0) {
      await prisma.inventory.create({
        data: { productId: product.id, quantity: openingStock },
      });
      await prisma.inventoryMovement.create({
        data: {
          productId: product.id,
          quantity: openingStock,
          type: "IN",
          reference: OPENING_STOCK_REFERENCE,
        },
      });
    }
  }

  log(
    `Demo data: created ${created.categories} categories, ` +
      `${created.suppliers} suppliers, ${created.products} products ` +
      "(existing ones left unchanged)",
  );
  return created;
};

// Checks every setting first, so a typo stops the seed before it writes
// anything. Then does all the work in one locked transaction.
const seed = async (
  prisma,
  env = process.env,
  log = console.info,
  { demoData = DEMO_DATA } = {},
) => {
  readAdminSettings(env);
  const demoSettings = readDemoSettings(env);

  return prisma.$transaction(async (tx) => {
    await takeSeedLock(tx);
    await seedRoles(tx, log);
    const admin = await seedFirstAdmin(tx, env, log);
    const demo = await seedDemoData(tx, demoSettings, log, demoData);
    return { admin, demo };
  }, SEED_TRANSACTION_OPTIONS);
};

// Only touch the real database when this file is run directly,
// not when a test loads it.
if (require.main === module) {
  const prisma = require("../src/config/prisma");

  seed(prisma)
    .catch((error) => {
      console.error("Seeding failed:", error.message);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}

module.exports = {
  ROLES,
  DEMO_DATA,
  DEMO_SKU_PREFIX,
  OPENING_STOCK_REFERENCE,
  SEED_TRANSACTION_OPTIONS,
  readDemoSettings,
  seedRoles,
  seedFirstAdmin,
  seedDemoData,
  seed,
};
