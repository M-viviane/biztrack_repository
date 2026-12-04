// prisma/seed.js: creates the roles and the first ADMIN from env,
// and is safe to run again. Uses a fake Prisma client (no database).

const { test } = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcrypt");

const { seed, seedFirstAdmin, ROLES } = require("../prisma/seed");

const fakeDb = ({ roles = [], users = [] } = {}) => {
  const state = { roles: [...roles], users: [...users] };
  const matches = (row, where) =>
    Object.entries(where).every(([k, v]) => row[k] === v);
  const prisma = {
    roles: {
      findFirst: async ({ where }) =>
        state.roles.find((r) => matches(r, where)) ?? null,
      create: async ({ data }) => {
        const row = { id: state.roles.length + 1, ...data };
        state.roles.push(row);
        return row;
      },
    },
    users: {
      findFirst: async ({ where }) =>
        state.users.find((u) => matches(u, where)) ?? null,
      findUnique: async ({ where }) =>
        state.users.find((u) => matches(u, where)) ?? null,
      create: async ({ data }) => {
        const row = { id: state.users.length + 1, ...data };
        state.users.push(row);
        return row;
      },
    },
  };
  return { prisma, state };
};

const ENV = {
  SEED_ADMIN_EMAIL: "  Owner@Shop.COM ",
  SEED_ADMIN_PASSWORD: "a-long-owner-password",
  SEED_ADMIN_NAME: "Diane",
};

const quiet = () => {};

test("an empty database gets the three roles and the first ADMIN", async () => {
  const { prisma, state } = fakeDb();
  const logs = [];

  await seed(prisma, ENV, (line) => logs.push(line));

  assert.deepEqual(
    state.roles.map((r) => r.name),
    ROLES.map((r) => r.name),
  );
  assert.equal(state.users.length, 1);
  const [admin] = state.users;
  assert.equal(admin.email, "owner@shop.com");
  assert.equal(admin.name, "Diane");
  assert.equal(admin.role_id, state.roles.find((r) => r.name === "ADMIN").id);
  assert.equal(admin.mustChangePassword, false);
  assert.equal(bcrypt.getRounds(admin.password), 12);
  assert.ok(await bcrypt.compare(ENV.SEED_ADMIN_PASSWORD, admin.password));

  // The password is never printed.
  assert.ok(!logs.join("\n").includes(ENV.SEED_ADMIN_PASSWORD));
});

test("running the seed again changes nothing", async () => {
  const { prisma, state } = fakeDb();
  await seed(prisma, ENV, quiet);
  const snapshot = JSON.stringify(state);

  await seed(
    prisma,
    { ...ENV, SEED_ADMIN_PASSWORD: "a-different-password" },
    quiet,
  );
  assert.equal(JSON.stringify(state), snapshot);
});

test("no admin is created when the env variables are not set", async () => {
  const { prisma, state } = fakeDb();

  await seed(prisma, {}, quiet);
  assert.equal(state.roles.length, 3);
  assert.equal(state.users.length, 0);
});

test("no second admin if one already exists; an existing email is never touched", async () => {
  const existingAdmin = fakeDb({
    roles: [{ id: 1, name: "ADMIN" }],
    users: [{ id: 1, email: "boss@shop.com", role_id: 1 }],
  });
  assert.equal(
    await seedFirstAdmin(existingAdmin.prisma, ENV, quiet),
    "skipped-admin-exists",
  );
  assert.equal(existingAdmin.state.users.length, 1);

  const emailTaken = fakeDb({
    roles: [{ id: 1, name: "ADMIN" }],
    users: [{ id: 1, email: "owner@shop.com", role_id: 3, password: "old" }],
  });
  assert.equal(
    await seedFirstAdmin(emailTaken.prisma, ENV, quiet),
    "skipped-email-taken",
  );
  assert.deepEqual(emailTaken.state.users, [
    { id: 1, email: "owner@shop.com", role_id: 3, password: "old" },
  ]);
});

test("bad first-admin settings stop the seed with a clear message", async () => {
  const cases = [
    [{ ...ENV, SEED_ADMIN_PASSWORD: "short" }, /at least 12 characters/],
    [{ ...ENV, SEED_ADMIN_EMAIL: "not-an-email" }, /not a valid email/],
    [{ SEED_ADMIN_PASSWORD: "a-long-owner-password" }, /SEED_ADMIN_EMAIL/],
  ];

  for (const [env, message] of cases) {
    const { prisma, state } = fakeDb({ roles: [{ id: 1, name: "ADMIN" }] });
    await assert.rejects(seedFirstAdmin(prisma, env, quiet), message);
    assert.equal(state.users.length, 0);
  }
});
