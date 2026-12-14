// scripts/create-business.js (npm run business:create) with a fake database:
// settings, refusals, one transaction, first-login password change.
// test/tenancy.db.test.js uses it on real PostgreSQL.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcrypt");

const { createBusiness } = require("../scripts/create-business");
const { getTenantScope } = require("../src/config/tenantContext");

const ENV = {
  BUSINESS_NAME: "  Corner Shop ",
  BUSINESS_ADMIN_EMAIL: " Owner@Corner.EXAMPLE ",
  BUSINESS_ADMIN_PASSWORD: "a-long-enough-password",
};

const fakeDb = ({ businesses = [], users = [], roles = [{ id: 1, name: "ADMIN" }] } = {}) => {
  const state = { businesses: [...businesses], users: [...users], roles };
  const scopes = [];
  const lower = (s) => s.toLowerCase();
  const tx = {
    $executeRaw: async () => 1,
    business: {
      findFirst: async ({ where }) =>
        state.businesses.find((b) => lower(b.name) === lower(where.name.equals)) ?? null,
      create: async ({ data }) => {
        const row = { id: state.businesses.length + 10, ...data };
        state.businesses.push(row);
        return { id: row.id };
      },
    },
    user: {
      findUnique: async ({ where }) => {
        scopes.push(["user.findUnique", getTenantScope()]);
        return state.users.find((u) => u.email === where.email) ?? null;
      },
      create: async ({ data }) => {
        scopes.push(["user.create", getTenantScope()]);
        state.users.push({ id: state.users.length + 1, ...data });
        return { email: data.email };
      },
    },
    role: {
      findUnique: async ({ where }) => state.roles.find((r) => r.name === where.name) ?? null,
    },
  };
  const prisma = {
    $transaction: async (work) => {
      const backup = structuredClone(state);
      try {
        return await work(tx);
      } catch (error) {
        Object.assign(state, backup);
        throw error;
      }
    },
  };
  return { prisma, state, scopes };
};

test("creates the business and its first ADMIN, who must change the password", async () => {
  const db = fakeDb();
  const result = await createBusiness(db.prisma, ENV);

  assert.deepEqual(db.state.businesses, [{ id: 10, name: "Corner Shop" }]);
  assert.deepEqual(result, { businessId: 10, email: "owner@corner.example" });
  const [admin] = db.state.users;
  assert.equal(admin.businessId, 10);
  assert.equal(admin.role_id, 1);
  assert.equal(admin.name, "Owner");
  assert.equal(admin.mustChangePassword, true);
  assert.equal(bcrypt.getRounds(admin.password), 12);
  assert.ok(await bcrypt.compare(ENV.BUSINESS_ADMIN_PASSWORD, admin.password));
  // The result never contains the password or its hash.
  assert.ok(!JSON.stringify(result).includes("password"));

  // The email check looks in every business; the user is created as the new one.
  assert.deepEqual(db.scopes, [
    ["user.findUnique", { system: "business:create: emails are global" }],
    ["user.create", { businessId: 10 }],
  ]);
});

test("refuses an email used in any business, a duplicate name, and missing roles", async () => {
  const usedEmail = fakeDb({ users: [{ id: 1, email: "owner@corner.example", businessId: 3 }] });
  await assert.rejects(createBusiness(usedEmail.prisma, ENV), /already used/);
  assert.equal(usedEmail.state.businesses.length, 0, "no business left behind");

  const sameName = fakeDb({ businesses: [{ id: 1, name: "CORNER SHOP" }] });
  await assert.rejects(createBusiness(sameName.prisma, ENV), /name already exists/);
  assert.equal(sameName.state.users.length, 0);

  const noRoles = fakeDb({ roles: [] });
  await assert.rejects(createBusiness(noRoles.prisma, ENV), /db:seed/);
  assert.equal(noRoles.state.businesses.length, 0);
});

test("bad settings are refused before anything is written", async () => {
  const cases = [
    [{ ...ENV, BUSINESS_NAME: "   " }, /BUSINESS_NAME/],
    [{ ...ENV, BUSINESS_ADMIN_EMAIL: "nope" }, /not a valid email/],
    [{ ...ENV, BUSINESS_ADMIN_PASSWORD: "short" }, /at least 12/],
    [{ ...ENV, BUSINESS_ADMIN_PASSWORD: "x".repeat(73) }, /72/],
    [{ BUSINESS_ADMIN_EMAIL: "a@b.example", BUSINESS_ADMIN_PASSWORD: "a-long-enough-password" }, /BUSINESS_NAME/],
  ];
  for (const [env, message] of cases) {
    const db = fakeDb();
    await assert.rejects(createBusiness(db.prisma, env), message);
    assert.equal(db.state.businesses.length, 0);
    assert.equal(db.state.users.length, 0);
  }
});

test("the error for bad settings never contains the password", async () => {
  const secret = "short-pw";
  await assert.rejects(
    createBusiness(fakeDb().prisma, { ...ENV, BUSINESS_ADMIN_PASSWORD: secret }),
    (error) => !error.message.includes(secret),
  );
});
