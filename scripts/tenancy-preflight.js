// Read-only check of a database BEFORE the business_data_isolation migration
// is applied to it (staging, production, a copy of either).
// Run: npm run tenancy:preflight         (uses DATABASE_URL)
// Decisions: docs/adr/0005-business-data-isolation.md
//
// It never writes: everything runs in one READ ONLY transaction. It prints
// counts only (no emails, names or other personal data) and says whether
// the migration can go ahead. Exits 1 when it finds a blocker.
//
// What the migration will do (so what this checks):
// - every existing row of the 14 business tables goes into ONE new business
//   named "Default business". That is only right if all existing data
//   belongs to one shop: this script cannot know that, a person must
//   confirm it (the "ownership" line below).
// - category names and product SKUs become unique per business. With one
//   business they stay exactly as unique as now, so nothing can clash.
// - access tokens issued before the migration have no businessId and are
//   refused (401); the apps get a new one with their refresh token.

const { Client } = require("pg");

const MIGRATION = "20261213100000_business_data_isolation";

// Mapped table names of the models that get business_id.
const BUSINESS_TABLES = [
  "categories",
  "product",
  "inventory",
  "inventory_movements",
  "suppliers",
  "purchases",
  "purchase_items",
  "sales",
  "sale_items",
  "sale_returns",
  "sale_return_items",
  "expenses",
  "users",
  "audit_logs",
];

const tableExists = async (db, table) => {
  const { rows } = await db.query(
    "SELECT to_regclass($1) IS NOT NULL AS present",
    [`public."${table}"`],
  );
  return rows[0].present;
};

const countRows = async (db, table) => {
  // table comes from the fixed list above, never from input.
  const { rows } = await db.query(`SELECT count(*)::int AS n FROM "${table}"`);
  return rows[0].n;
};

const preflight = async (db) => {
  const blockers = [];
  const notes = [];

  await db.query("BEGIN READ ONLY");
  try {
    const hasMigrationsTable = await tableExists(db, "_prisma_migrations");
    if (!hasMigrationsTable) {
      blockers.push("no _prisma_migrations table: this is not a Prisma Migrate database");
      return { blockers, notes, report: null };
    }

    const { rows: migrations } = await db.query(
      `SELECT migration_name, finished_at IS NOT NULL AS finished,
              rolled_back_at IS NOT NULL AS rolled_back
         FROM "_prisma_migrations" ORDER BY started_at`,
    );
    const failed = migrations.filter((m) => !m.finished && !m.rolled_back);
    if (failed.length > 0) {
      blockers.push(
        `${failed.length} migration(s) started but not finished: ${failed
          .map((m) => m.migration_name)
          .join(", ")}`,
      );
    }
    const applied = migrations.some(
      (m) => m.migration_name === MIGRATION && m.finished,
    );

    const businessesTable = await tableExists(db, "businesses");
    if (applied || businessesTable) {
      notes.push("the business migration is already applied: nothing to do");
    }

    const counts = {};
    for (const table of BUSINESS_TABLES) {
      counts[table] = (await tableExists(db, table))
        ? await countRows(db, table)
        : "missing (an earlier migration is still pending)";
    }
    const totalRows = Object.values(counts)
      .filter((n) => typeof n === "number")
      .reduce((sum, n) => sum + n, 0);

    let usersWithoutRole = 0;
    let activeRefreshTokens = 0;
    if (await tableExists(db, "users")) {
      ({
        rows: [{ n: usersWithoutRole }],
      } = await db.query(
        `SELECT count(*)::int AS n FROM "users" WHERE role_id IS NULL`,
      ));
    }
    if (await tableExists(db, "refresh_tokens")) {
      ({
        rows: [{ n: activeRefreshTokens }],
      } = await db.query(
        `SELECT count(*)::int AS n FROM "refresh_tokens"
          WHERE revoked_at IS NULL AND expires_at > now()`,
      ));
    }

    if (usersWithoutRole > 0) {
      notes.push(
        `${usersWithoutRole} user(s) have no role: they go into the business too, still without a role (they can log in but every role-checked route answers 403)`,
      );
    }
    if (activeRefreshTokens > 0) {
      notes.push(
        `${activeRefreshTokens} active login(s): their current access tokens are refused after the migration; the apps must refresh (or log in) once`,
      );
    }
    if (!applied && totalRows > 0) {
      notes.push(
        `${totalRows} existing row(s) will ALL be put in one new business "Default business"`,
      );
    }

    return {
      blockers,
      notes,
      report: {
        database: (await db.query("SELECT current_database() AS name")).rows[0]
          .name,
        migrationsApplied: migrations.filter((m) => m.finished).length,
        businessMigrationApplied: applied,
        rows: counts,
        usersWithoutRole,
        activeRefreshTokens,
      },
    };
  } finally {
    await db.query("ROLLBACK");
  }
};

if (require.main === module) {
  require("dotenv").config({ quiet: true });
  const db = new Client({ connectionString: process.env.DATABASE_URL });

  db.connect()
    .then(() => preflight(db))
    .then(({ blockers, notes, report }) => {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      for (const note of notes) console.info(`NOTE: ${note}`);
      console.info(
        "OWNERSHIP: confirm that ALL existing data belongs to ONE business before migrating.",
      );
      console.info(
        "Before migrating: take a backup you have restored once, and get explicit approval.",
      );
      if (blockers.length > 0) {
        console.error(`BLOCKED:\n${blockers.map((b) => `  - ${b}`).join("\n")}`);
        process.exitCode = 1;
      } else {
        console.info("No blockers found.");
      }
    })
    .catch((error) => {
      // No connection string or host in the message.
      console.error(`Preflight could not run: ${error.code ?? error.message}`);
      process.exitCode = 1;
    })
    .finally(() => db.end());
}

module.exports = { preflight, BUSINESS_TABLES, MIGRATION };
