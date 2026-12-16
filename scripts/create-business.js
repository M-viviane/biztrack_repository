// Creates a new business and its first ADMIN.
// Run: npm run business:create
// Decisions: docs/adr/0005-business-data-isolation.md
//
// Settings come only from environment variables (never from command-line
// arguments, which end up in shell history and process lists):
//
//   BUSINESS_NAME=Kigali Corner Shop
//   BUSINESS_ADMIN_EMAIL=owner@corner.example
//   BUSINESS_ADMIN_PASSWORD=<12 to 72 characters>
//   BUSINESS_ADMIN_NAME=Owner          (optional)
//
// - Refuses an email any account already uses (emails are unique across all
//   businesses) and a business name that already exists (ignoring case).
// - Business and admin are created in one transaction: both or neither.
// - The admin must change the password at the first login.
// - Prints only the new business id and the admin email. No audit row: it is
//   setup, not something a user did in the app.
// - Roles must exist first: run npm run db:seed once.

const { z } = require("zod");

const {
  runAsSystem,
  runWithBusiness,
} = require("../src/config/tenantContext");
const { hashPassword } = require("../src/utils/password");

const envSchema = z.object({
  BUSINESS_NAME: z
    .string({ error: "BUSINESS_NAME is required" })
    .trim()
    .min(1, "BUSINESS_NAME must not be blank")
    .max(255, "BUSINESS_NAME must not exceed 255 characters"),
  BUSINESS_ADMIN_EMAIL: z
    .string({ error: "BUSINESS_ADMIN_EMAIL is required" })
    .trim()
    .toLowerCase()
    .email("BUSINESS_ADMIN_EMAIL is not a valid email"),
  BUSINESS_ADMIN_PASSWORD: z
    .string({ error: "BUSINESS_ADMIN_PASSWORD is required" })
    .min(12, "BUSINESS_ADMIN_PASSWORD must be at least 12 characters")
    .max(72, "BUSINESS_ADMIN_PASSWORD must not exceed 72 characters"),
  BUSINESS_ADMIN_NAME: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().trim().min(1).max(100).default("Owner"),
  ),
});

// Shared with nothing else: only one business:create runs at a time, so two
// runs with the same name cannot both pass the name check.
const takeCreateLock = (tx) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(7310225002)`;

const readSettings = (env) => {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid settings:\n${issues}`);
  }
  return {
    name: parsed.data.BUSINESS_NAME,
    email: parsed.data.BUSINESS_ADMIN_EMAIL,
    password: parsed.data.BUSINESS_ADMIN_PASSWORD,
    adminName: parsed.data.BUSINESS_ADMIN_NAME,
  };
};

// Returns { businessId, email }. Throws (and creates nothing) on any problem.
const createBusiness = async (prisma, env = process.env) => {
  const settings = readSettings(env);
  const passwordHash = await hashPassword(settings.password);

  return prisma.$transaction(async (tx) => {
    await takeCreateLock(tx);

    const sameName = await tx.business.findFirst({
      where: { name: { equals: settings.name, mode: "insensitive" } },
      select: { id: true },
    });
    if (sameName) {
      throw new Error("A business with this name already exists");
    }

    const sameEmail = await runAsSystem("business:create: emails are global", () =>
      tx.user.findUnique({
        where: { email: settings.email },
        select: { id: true },
      }),
    );
    if (sameEmail) {
      throw new Error("This email is already used by another account");
    }

    const adminRole = await tx.role.findUnique({ where: { name: "ADMIN" } });
    if (!adminRole) {
      throw new Error("The ADMIN role is missing: run npm run db:seed first");
    }

    const business = await tx.business.create({
      data: { name: settings.name },
      select: { id: true },
    });

    const admin = await runWithBusiness(business.id, () =>
      tx.user.create({
        data: {
          name: settings.adminName,
          email: settings.email,
          password: passwordHash,
          role_id: adminRole.id,
          mustChangePassword: true,
          businessId: business.id,
        },
        select: { email: true },
      }),
    );

    return { businessId: business.id, email: admin.email };
  });
};

if (require.main === module) {
  require("dotenv").config({ quiet: true });
  const prisma = require("../src/config/prisma");

  createBusiness(prisma)
    .then(({ businessId, email }) => {
      console.info(`Created business ${businessId} with admin ${email}`);
      console.info("The admin must change the password at the first login.");
    })
    .catch((error) => {
      // A unique-email race lands here as P2002: same message as the check.
      const message =
        error.code === "P2002"
          ? "This email is already used by another account"
          : error.message;
      console.error(`Could not create the business: ${message}`);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}

module.exports = { createBusiness, readSettings };
