require("dotenv").config(); //importing env

const { PrismaClient, Prisma } = require("@prisma/client");
const { PrismaPg } = require("@prisma/adapter-pg");

const { businessScopeExtension } = require("./tenantExtension");

const adapter = new PrismaPg({
  connectionString: process.env.DATABASE_URL,
});

// Every query the app makes goes through the business scope: it only ever
// sees and writes the logged-in user's business, and refuses to run when no
// business is known (src/config/tenantExtension.js, ADR 0005).
const prisma = new PrismaClient({
  adapter,
}).$extends(businessScopeExtension(Prisma));

module.exports = prisma;
