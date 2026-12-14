// Refuses any database that is not a disposable BizTrack test database.
//
// Used by scripts/disposable-db.js (before it creates or migrates anything) and by
// the real-database tests (before they write anything).
//
// Why both checks are needed:
// - checkTestDatabaseUrl looks at the address BEFORE connecting.
// - assertConnectedDatabase asks the server which database it really is
//   connected to. Several files load .env (prisma.config.ts,
//   src/config/prisma.js, prisma/seed.js, ...), and dotenv fills in any
//   variable that is not set, so a missing or empty DATABASE_URL silently
//   becomes the development database. Only the server's answer proves the
//   connection is not that database.
//
// It reads the database NAME from .env to refuse it, without loading .env
// into process.env, and never prints a user name or password.

const fs = require("node:fs");
const path = require("node:path");
const dotenv = require("dotenv");

// biztrack_test, biztrack_isolation_test, biztrack_seed_test, ...
const TEST_DATABASE_NAME = /^biztrack(_[a-z0-9]+)*_test$/;

// Never a test database, whatever else is configured.
const PROTECTED_DATABASES = new Set([
  "biztracke_db",
  "biztrack_db",
  "postgres",
  "template0",
  "template1",
]);

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

class TestDatabaseError extends Error {
  constructor(message) {
    super(message);
    this.name = "TestDatabaseError";
  }
}

const databaseName = (connectionString) =>
  decodeURIComponent(new URL(connectionString).pathname.replace(/^\//, ""));

// The database named by DATABASE_URL in .env (the development database), or
// null. Parsed from the file only: process.env is not changed.
const envFileDatabaseName = (root = path.join(__dirname, "..")) => {
  const file = path.join(root, ".env");
  if (!fs.existsSync(file)) return null;
  const { DATABASE_URL } = dotenv.parse(fs.readFileSync(file));
  if (!DATABASE_URL) return null;
  try {
    return databaseName(DATABASE_URL);
  } catch {
    return null;
  }
};

// Checks an address before anything connects to it. Returns the database name.
const checkTestDatabaseUrl = (
  url,
  { label = "SEED_TEST_DATABASE_URL", root, localOnly = false } = {},
) => {
  if (typeof url !== "string" || url.trim() === "") {
    throw new TestDatabaseError(`${label} is empty`);
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new TestDatabaseError(`${label} is not a valid address`);
  }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
    throw new TestDatabaseError(`${label} is not a PostgreSQL address`);
  }
  const name = databaseName(url);
  if (!TEST_DATABASE_NAME.test(name)) {
    throw new TestDatabaseError(
      `${label}: database "${name}" is not a test database ` +
        "(the name must look like biztrack_<something>_test)",
    );
  }
  if (PROTECTED_DATABASES.has(name)) {
    throw new TestDatabaseError(`${label}: database "${name}" is protected`);
  }
  const developmentName = envFileDatabaseName(root);
  if (developmentName && developmentName === name) {
    throw new TestDatabaseError(
      `${label}: database "${name}" is the DATABASE_URL database in .env`,
    );
  }
  if (localOnly && !LOCAL_HOSTS.has(parsed.hostname)) {
    throw new TestDatabaseError(
      `${label}: only a database on this machine (localhost) is allowed`,
    );
  }
  return name;
};

// Asks the server which database the connection really uses.
// `currentDatabase` is an async function that returns SELECT current_database().
const assertConnectedDatabase = async (currentDatabase, expectedName) => {
  const actual = await currentDatabase();
  if (actual !== expectedName) {
    throw new TestDatabaseError(
      `Connected to database "${actual}", expected "${expectedName}". Stopping.`,
    );
  }
  if (!TEST_DATABASE_NAME.test(actual) || PROTECTED_DATABASES.has(actual)) {
    throw new TestDatabaseError(
      `Connected to database "${actual}", which is not a test database. Stopping.`,
    );
  }
  const developmentName = envFileDatabaseName();
  if (developmentName && developmentName === actual) {
    throw new TestDatabaseError(
      `Connected to the .env database "${actual}". Stopping.`,
    );
  }
  return actual;
};

// For a Prisma client (raw query, not seen by the business-scope extension).
const prismaCurrentDatabase = (prisma) => async () => {
  const rows = await prisma.$queryRaw`SELECT current_database() AS name`;
  return rows[0].name;
};

module.exports = {
  TEST_DATABASE_NAME,
  PROTECTED_DATABASES,
  TestDatabaseError,
  databaseName,
  envFileDatabaseName,
  checkTestDatabaseUrl,
  assertConnectedDatabase,
  prismaCurrentDatabase,
};
