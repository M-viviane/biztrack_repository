// Fills a new database with the data the app needs to work.
// Run: npm run db:seed   (Prisma runs this file; see prisma.config.ts)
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
//    changes an existing user, so running it again is always safe.
//    Remove SEED_ADMIN_PASSWORD from the environment once the admin exists.

require("dotenv").config({ quiet: true });

const { z } = require("zod");

const { hashPassword } = require("../src/utils/password");

// The roles the app checks in roleMiddleware.
const ROLES = [
  { name: "ADMIN", description: "Full access, including users and settings" },
  { name: "MANAGER", description: "Runs the shop: stock, purchases, reports" },
  { name: "STAFF", description: "Day-to-day work: sales and stock lookups" },
];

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

// Returns what it did: "skipped-no-env" | "skipped-admin-exists" |
// "skipped-email-taken" | "created".
const seedFirstAdmin = async (
  prisma,
  env = process.env,
  log = console.info,
) => {
  if (!env.SEED_ADMIN_EMAIL && !env.SEED_ADMIN_PASSWORD) {
    log("First admin: SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD not set, skipped");
    return "skipped-no-env";
  }

  const parsed = adminEnvSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid first-admin settings:\n${problems}`);
  }
  const {
    SEED_ADMIN_EMAIL: email,
    SEED_ADMIN_PASSWORD: password,
    SEED_ADMIN_NAME: name,
  } = parsed.data;

  const adminRole = await prisma.role.findUnique({ where: { name: "ADMIN" } });

  const existingAdmin = await prisma.user.findFirst({
    where: { role_id: adminRole.id },
  });
  if (existingAdmin) {
    log("First admin: an ADMIN already exists, skipped");
    return "skipped-admin-exists";
  }

  const sameEmail = await prisma.user.findUnique({ where: { email } });
  if (sameEmail) {
    log(`First admin: ${email} is already used by another account, skipped`);
    return "skipped-email-taken";
  }

  await prisma.user.create({
    data: {
      name,
      email,
      password: await hashPassword(password),
      role_id: adminRole.id,
      mustChangePassword: false, // the owner chose this password
    },
  });
  log(`First admin: created ${email}`);
  return "created";
};

const seed = async (prisma, env = process.env, log = console.info) => {
  await seedRoles(prisma, log);
  await seedFirstAdmin(prisma, env, log);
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

module.exports = { ROLES, seedRoles, seedFirstAdmin, seed };
