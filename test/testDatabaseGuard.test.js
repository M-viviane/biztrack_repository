// scripts/testDatabaseGuard.js and scripts/disposable-db.js refuse every database
// that is not a disposable BizTrack test database, BEFORE connecting.
// No database is used here.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  checkTestDatabaseUrl,
  assertConnectedDatabase,
  TestDatabaseError,
} = require("../scripts/testDatabaseGuard");
const { main } = require("../scripts/disposable-db");

const at = (name, host = "localhost") =>
  `postgresql://user:secret@${host}:5432/${name}`;

// A folder with its own .env, so the test does not depend on the real one.
const withEnvFile = (databaseName, run) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "biztrack-guard-"));
  try {
    fs.writeFileSync(
      path.join(root, ".env"),
      `DATABASE_URL=${at(databaseName)}\n`,
    );
    return run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

const refuses = (fn, pattern) =>
  assert.throws(fn, (error) => {
    assert.ok(error instanceof TestDatabaseError);
    if (pattern) assert.match(error.message, pattern);
    assert.doesNotMatch(error.message, /secret/);
    return true;
  });

test("accepts BizTrack test database names", () => {
  withEnvFile("biztracke_db", (root) => {
    for (const name of [
      "biztrack_test",
      "biztrack_isolation_test",
      "biztrack_seed_test",
    ]) {
      assert.equal(checkTestDatabaseUrl(at(name), { root }), name);
    }
  });
});

test("refuses the development database and anything not named as a test database", () => {
  withEnvFile("biztracke_db", (root) => {
    for (const name of [
      "biztracke_db",
      "biztrack_db",
      "postgres",
      "template1",
      "biztrack",
      "biztrack_test_copy",
      "production_test",
      "BIZTRACK_X_TEST",
      "biztrack-x_test",
      "",
    ]) {
      refuses(() => checkTestDatabaseUrl(at(name), { root }));
    }
  });
});

test("refuses the .env database even when its name looks like a test database", () => {
  withEnvFile("biztrack_dev_test", (root) => {
    refuses(
      () => checkTestDatabaseUrl(at("biztrack_dev_test"), { root }),
      /\.env/,
    );
  });
});

test("refuses an empty, invalid or non-PostgreSQL address", () => {
  refuses(() => checkTestDatabaseUrl(undefined), /empty/);
  refuses(() => checkTestDatabaseUrl("   "), /empty/);
  refuses(() => checkTestDatabaseUrl("not a url"), /valid/);
  refuses(() => checkTestDatabaseUrl("mysql://u:p@localhost/biztrack_test"));
});

test("localOnly refuses another host", () => {
  withEnvFile("biztracke_db", (root) => {
    refuses(
      () =>
        checkTestDatabaseUrl(at("biztrack_x_test", "db.example.com"), {
          root,
          localOnly: true,
        }),
      /localhost/,
    );
    assert.equal(
      checkTestDatabaseUrl(at("biztrack_x_test", "127.0.0.1"), {
        root,
        localOnly: true,
      }),
      "biztrack_x_test",
    );
  });
});

test("the server's answer must be the expected test database", async () => {
  await assertConnectedDatabase(async () => "biztrack_x_test", "biztrack_x_test");
  for (const actual of ["biztracke_db", "biztrack_y_test", "postgres"]) {
    await assert.rejects(
      assertConnectedDatabase(async () => actual, "biztrack_x_test"),
      TestDatabaseError,
    );
  }
});

test("disposable-db.js refuses before connecting", async () => {
  const saved = process.env.TEST_DATABASE_URL;
  try {
    // Unknown command / missing name.
    await assert.rejects(main(["drop", "biztrack_x_test"]), /Usage/);
    await assert.rejects(main(["create"]), /Usage/);
    // The development database, by name and by address.
    process.env.TEST_DATABASE_URL = at("biztracke_db");
    await assert.rejects(main(["create", "biztracke_db"]), TestDatabaseError);
    // An address naming another database than the command line.
    process.env.TEST_DATABASE_URL = at("biztrack_other_test");
    await assert.rejects(main(["migrate", "biztrack_x_test"]), /not "biztrack_x_test"/);
    // A remote server.
    process.env.TEST_DATABASE_URL = at("biztrack_x_test", "db.example.com");
    await assert.rejects(main(["migrate", "biztrack_x_test"]), /localhost/);
  } finally {
    if (saved === undefined) delete process.env.TEST_DATABASE_URL;
    else process.env.TEST_DATABASE_URL = saved;
  }
});
