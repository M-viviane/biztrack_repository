// A disposable PostgreSQL database for the real-database tests
// (test/seed.db.test.js, test/tenancy.db.test.js).
//
//   node scripts/disposable-db.js create  biztrack_isolation_test
//   node scripts/disposable-db.js migrate biztrack_isolation_test
//   node scripts/disposable-db.js test    biztrack_isolation_test [test files...]
//
// The server, user and password are those of DATABASE_URL in .env, with only
// the database name changed; set TEST_DATABASE_URL to use a full address
// instead. Either way, scripts/testDatabaseGuard.js must accept the name
// (biztrack_<something>_test, never the .env database) and the host must be
// localhost, before anything connects.
//
// - create refuses a database that already exists. It never empties,
//   replaces or drops a database; there is no drop command.
// - migrate and test first ask the server for current_database() and stop if
//   it is not the test database. Prisma is started with DATABASE_URL set
//   explicitly in its own environment, so .env cannot fill it in.
// - Nothing here prints a user name or password.

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const dotenv = require("dotenv");
const { Client } = require("pg");

const {
  checkTestDatabaseUrl,
  assertConnectedDatabase,
  TestDatabaseError,
} = require("./testDatabaseGuard");

const ROOT = path.join(__dirname, "..");
const MIGRATIONS = path.join(ROOT, "prisma", "migrations");
const PRISMA_CLI = require.resolve("prisma/build/index.js", { paths: [ROOT] });

// The address of the test database: TEST_DATABASE_URL, or the .env server
// with the database name replaced. .env is parsed, not loaded.
const testDatabaseUrl = (name) => {
  if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;
  const file = path.join(ROOT, ".env");
  const base = fs.existsSync(file)
    ? dotenv.parse(fs.readFileSync(file)).DATABASE_URL
    : undefined;
  if (!base) {
    throw new TestDatabaseError(
      "No server to use: set TEST_DATABASE_URL, or DATABASE_URL in .env",
    );
  }
  const url = new URL(base);
  url.pathname = `/${encodeURIComponent(name)}`;
  return url.toString();
};

// The same server, maintenance database "postgres": only to CREATE DATABASE.
const maintenanceUrl = (url) => {
  const admin = new URL(url);
  admin.pathname = "/postgres";
  return admin.toString();
};

const withClient = async (connectionString, work) => {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
};

const currentDatabaseOf = (client) => async () =>
  (await client.query("SELECT current_database() AS name")).rows[0].name;

const migrationFolders = () =>
  fs
    .readdirSync(MIGRATIONS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

// Every migration folder applied and finished, none failed or rolled back.
const checkMigrated = async (client) => {
  const table = await client.query(
    "SELECT to_regclass('public._prisma_migrations') AS t",
  );
  if (!table.rows[0].t) {
    throw new TestDatabaseError("The test database is not migrated yet");
  }
  const { rows } = await client.query(
    `SELECT migration_name FROM _prisma_migrations
      WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`,
  );
  const applied = new Set(rows.map((row) => row.migration_name));
  const missing = migrationFolders().filter((name) => !applied.has(name));
  if (missing.length > 0) {
    throw new TestDatabaseError(
      `Migrations not applied: ${missing.join(", ")}`,
    );
  }
  return applied.size;
};

const create = async (name, url) => {
  const exists = await withClient(maintenanceUrl(url), async (client) => {
    const { rowCount } = await client.query(
      "SELECT 1 FROM pg_database WHERE datname = $1",
      [name],
    );
    if (rowCount > 0) return true;
    // name matched TEST_DATABASE_NAME (lower-case letters, digits, _ only),
    // so it is safe as a quoted identifier.
    await client.query(`CREATE DATABASE "${name}"`);
    return false;
  });
  if (exists) {
    throw new TestDatabaseError(
      `Database "${name}" already exists. Nothing was changed ` +
        "(create never touches an existing database; use migrate or test).",
    );
  }
  await withClient(url, (client) =>
    assertConnectedDatabase(currentDatabaseOf(client), name),
  );
  console.info(`Created database "${name}".`);
};

const runPrisma = (args, url) => {
  // Explicit, non-empty DATABASE_URL in the child's own environment:
  // dotenv in prisma.config.ts does not override a variable that is set.
  const result = spawnSync(process.execPath, [PRISMA_CLI, ...args], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: url },
    stdio: "inherit",
  });
  if (result.status !== 0) {
    throw new TestDatabaseError(`prisma ${args.join(" ")} failed`);
  }
};

const migrate = async (name, url) => {
  await withClient(url, (client) =>
    assertConnectedDatabase(currentDatabaseOf(client), name),
  );
  runPrisma(["migrate", "deploy"], url);
  const applied = await withClient(url, async (client) => {
    await assertConnectedDatabase(currentDatabaseOf(client), name);
    return checkMigrated(client);
  });
  console.info(`Database "${name}" is migrated (${applied} migrations).`);
};

const runTests = async (name, url, files) => {
  await withClient(url, async (client) => {
    await assertConnectedDatabase(currentDatabaseOf(client), name);
    await checkMigrated(client);
  });
  const result = spawnSync(process.execPath, ["--test", ...files], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATABASE_URL: url,
      SEED_TEST_DATABASE_URL: url,
    },
    stdio: "inherit",
  });
  process.exitCode = result.status ?? 1;
};

const COMMANDS = { create, migrate, test: runTests };

const main = async (argv) => {
  const [command, name, ...files] = argv;
  if (!COMMANDS[command] || !name) {
    throw new TestDatabaseError(
      "Usage: node scripts/disposable-db.js <create|migrate|test> <biztrack_..._test> [test files]",
    );
  }
  const url = testDatabaseUrl(name);
  const checked = checkTestDatabaseUrl(url, {
    label: "Test database",
    root: ROOT,
    localOnly: true,
  });
  if (checked !== name) {
    throw new TestDatabaseError(
      `TEST_DATABASE_URL names "${checked}", not "${name}"`,
    );
  }
  await COMMANDS[command](name, url, files);
};

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    // Only our own messages; a pg error may quote the address, so it is
    // reduced to its code.
    console.error(
      error instanceof TestDatabaseError
        ? error.message
        : `Stopped: ${error.code || error.name}`,
    );
    process.exitCode = 1;
  });
}

module.exports = { testDatabaseUrl, maintenanceUrl, main };
