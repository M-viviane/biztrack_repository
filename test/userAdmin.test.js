// Admin-managed accounts: only people an admin trusts can get in.
//
// - no public /auth/register
// - ADMIN can create a user, change a role, deactivate / reactivate,
//   and force a password reset (all under /api/users)
// - a password set by an admin must be changed before anything else
// - /api/admin/users is merged into /api/users
//
// Integration tests: real Express app over HTTP, real bcrypt and JWTs,
// and an in-memory fake of the users / roles / refresh_tokens tables.

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const bcrypt = require("bcrypt");

process.env.JWT_SECRET = "test-only-secret";
process.env.LOGIN_RATE_LIMIT_MAX = "1000"; // these tests log in many times

const { createFakeUserDb } = require("./helpers/fakeUserDb");

// The app loads Prisma once, so the fake is a stable object whose tables
// are swapped for fresh ones before each test.
const fakePrisma = {};
const prismaPath = path.join(__dirname, "..", "src", "config", "prisma.js");
require.cache[prismaPath] = {
  id: prismaPath,
  filename: prismaPath,
  loaded: true,
  exports: fakePrisma,
};

const app = require("../src/app");
const { hashPassword } = require("../src/utils/password");

let server;
let baseUrl;
let db;

const ADMIN_PASSWORD = "admin-password-1";
let adminHash;

before(async () => {
  adminHash = await hashPassword(ADMIN_PASSWORD);
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

beforeEach(() => {
  db = createFakeUserDb();
  Object.assign(fakePrisma, db.prisma);
  db.state.users.push(
    {
      id: 1,
      name: "Owner",
      email: "owner@shop.com",
      password: adminHash,
      role_id: 1,
      isActive: true,
      tokenVersion: 0,
      mustChangePassword: false,
      businessId: 1,
      created_at: new Date(),
      updated_at: new Date(),
    },
    {
      id: 2,
      name: "Manager",
      email: "manager@shop.com",
      password: adminHash,
      role_id: 2,
      isActive: true,
      tokenVersion: 0,
      mustChangePassword: false,
      businessId: 1,
      created_at: new Date(),
      updated_at: new Date(),
    },
  );
});

const send = async (method, url, { token, body } = {}) => {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(baseUrl + url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

const login = (email, password) =>
  send("POST", "/api/auth/login", { body: { email, password } });

const adminToken = async () =>
  (await login("owner@shop.com", ADMIN_PASSWORD)).body.data.accessToken;

// Admin creates a STAFF user; returns { id, email, temporaryPassword }.
const createStaff = async (token, email = "ama@shop.com") => {
  const res = await send("POST", "/api/users", {
    token,
    body: { name: "Ama", email, role: "STAFF" },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return {
    id: res.body.data.user.id,
    email,
    temporaryPassword: res.body.data.temporaryPassword,
  };
};

const userRow = (id) => db.state.users.find((u) => u.id === id);

// ---- No public sign-up, one users API ---------------------------------------------
test("public POST /api/auth/register no longer exists (404)", async () => {
  const res = await send("POST", "/api/auth/register", {
    body: {
      name: "Mallory",
      email: "mallory@evil.com",
      password: "let-me-in-please",
    },
  });
  assert.equal(res.status, 404);
  assert.equal(db.state.users.length, 2);
});

test("/api/admin/users is merged into /api/users", async () => {
  const token = await adminToken();
  assert.equal((await send("GET", "/api/admin/users", { token })).status, 404);

  const res = await send("GET", "/api/users", { token });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.length, 2);
  // What the old admin list showed, plus the account flags; never secrets.
  for (const key of [
    "id",
    "name",
    "email",
    "role_id",
    "roles",
    "isActive",
    "mustChangePassword",
    "created_at",
    "updated_at",
  ]) {
    assert.ok(key in res.body.data[0], key);
  }
  assert.equal(res.body.data[0].password, undefined);
  assert.equal(res.body.data[0].tokenVersion, undefined);
});

test("only an ADMIN can use the user endpoints (403 for MANAGER)", async () => {
  const token = (await login("manager@shop.com", ADMIN_PASSWORD)).body.data
    .accessToken;

  const calls = [
    ["GET", "/api/users"],
    ["POST", "/api/users", { name: "X", email: "x@shop.com", role: "ADMIN" }],
    ["PATCH", "/api/users/2/role", { role: "ADMIN" }],
    ["PATCH", "/api/users/1/deactivate"],
    ["PATCH", "/api/users/1/activate"],
    ["POST", "/api/users/1/reset-password"],
  ];
  for (const [method, url, body] of calls) {
    const res = await send(method, url, { token, body });
    assert.equal(res.status, 403, `${method} ${url}`);
  }
  assert.equal(db.state.users.length, 2);
  assert.equal(userRow(2).role_id, 2);
});

// ---- Create a user -------------------------------------------------------------------
test("an ADMIN creates a user with a role and gets a one-time temporary password", async () => {
  const token = await adminToken();
  const res = await send("POST", "/api/users", {
    token,
    body: {
      name: "  Ama ",
      email: " Ama@Shop.COM ",
      role: "MANAGER",
      // Must all be ignored:
      password: "chosen-by-admin",
      isActive: false,
      mustChangePassword: false,
      role_id: 1,
    },
  });

  assert.equal(res.status, 201);
  const { user, temporaryPassword } = res.body.data;
  assert.equal(user.name, "Ama");
  assert.equal(user.email, "ama@shop.com");
  assert.equal(user.roles.name, "MANAGER");
  assert.equal(user.isActive, true);
  assert.equal(user.mustChangePassword, true);
  assert.equal(user.password, undefined);
  assert.match(temporaryPassword, /^[A-Za-z0-9_-]{16}$/);

  const row = userRow(user.id);
  assert.equal(bcrypt.getRounds(row.password), 12);
  assert.ok(await bcrypt.compare(temporaryPassword, row.password));
  assert.equal(await bcrypt.compare("chosen-by-admin", row.password), false);
});

test("creating a user: bad input is 400, a used email is 409", async () => {
  const token = await adminToken();

  const bad = await send("POST", "/api/users", {
    token,
    body: { name: "", email: "nope", role: "OWNER" },
  });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.body.error.details.map((d) => d.field).sort(), [
    "email",
    "name",
    "role",
  ]);

  const taken = await send("POST", "/api/users", {
    token,
    body: { name: "Copy", email: "MANAGER@shop.com", role: "STAFF" },
  });
  assert.equal(taken.status, 409);
  assert.equal(db.state.users.length, 2);
});

// ---- A temporary password must be changed first --------------------------------------
test("with a temporary password, a user can only see their profile and change it", async () => {
  const staff = await createStaff(await adminToken());

  const res = await login(staff.email, staff.temporaryPassword);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.user.mustChangePassword, true);
  const { accessToken } = res.body.data;

  const blocked = await send("GET", "/api/sales", { token: accessToken });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error.code, "PASSWORD_CHANGE_REQUIRED");

  const profile = await send("GET", "/api/auth/profile", {
    token: accessToken,
  });
  assert.equal(profile.status, 200);
  assert.equal(profile.body.data.mustChangePassword, true);
});

test("changing the password unlocks the account and ends other sessions", async () => {
  const staff = await createStaff(await adminToken());
  const first = (await login(staff.email, staff.temporaryPassword)).body.data;

  const wrong = await send("POST", "/api/auth/change-password", {
    token: first.accessToken,
    body: { currentPassword: "not-it", newPassword: "my-own-password" },
  });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body.error.code, "BAD_REQUEST");

  const same = await send("POST", "/api/auth/change-password", {
    token: first.accessToken,
    body: {
      currentPassword: staff.temporaryPassword,
      newPassword: staff.temporaryPassword,
    },
  });
  assert.equal(same.status, 400);
  assert.equal(same.body.error.code, "VALIDATION_ERROR");

  const ok = await send("POST", "/api/auth/change-password", {
    token: first.accessToken,
    body: {
      currentPassword: staff.temporaryPassword,
      newPassword: "my-own-password",
    },
  });
  assert.equal(ok.status, 200);
  const fresh = ok.body.data;
  assert.ok(fresh.accessToken && fresh.refreshToken);

  assert.equal(userRow(staff.id).mustChangePassword, false);
  // The new token gets past the gate (STAFF then meets the normal role check).
  const after = await send("GET", "/api/users", { token: fresh.accessToken });
  assert.equal(after.body.error.code, "FORBIDDEN");
  // Tokens from before the change are dead.
  assert.equal(
    (await send("GET", "/api/auth/profile", { token: first.accessToken }))
      .status,
    401,
  );
  assert.equal(
    (
      await send("POST", "/api/auth/refresh", {
        body: { refreshToken: first.refreshToken },
      })
    ).status,
    401,
  );
  // Only the new password works.
  assert.equal((await login(staff.email, staff.temporaryPassword)).status, 401);
  assert.equal((await login(staff.email, "my-own-password")).status, 200);
});

// ---- Change a role -------------------------------------------------------------------
test("an ADMIN changes a role and it applies on the user's next request", async () => {
  const token = await adminToken();
  const manager = (await login("manager@shop.com", ADMIN_PASSWORD)).body.data;

  const res = await send("PATCH", "/api/users/2/role", {
    token,
    body: { role: "STAFF" },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.roles.name, "STAFF");

  // Same token, no new login: the role comes from the database.
  const profile = await send("GET", "/api/auth/profile", {
    token: manager.accessToken,
  });
  assert.equal(profile.body.data.role, "STAFF");
});

test("changing a role: not your own (409), unknown user (404), bad role (400)", async () => {
  const token = await adminToken();

  assert.equal(
    (
      await send("PATCH", "/api/users/1/role", {
        token,
        body: { role: "STAFF" },
      })
    ).status,
    409,
  );
  assert.equal(userRow(1).role_id, 1, "the only admin is still an admin");

  assert.equal(
    (
      await send("PATCH", "/api/users/99/role", {
        token,
        body: { role: "STAFF" },
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await send("PATCH", "/api/users/2/role", {
        token,
        body: { role: "owner" },
      })
    ).status,
    400,
  );
  assert.equal(
    (await send("PATCH", "/api/users/2/role", { token, body: {} })).status,
    400,
  );
});

// ---- Deactivate / reactivate ---------------------------------------------------------
test("deactivating bumps tokenVersion; reactivating lets them log in again", async () => {
  const token = await adminToken();
  const before = userRow(2).tokenVersion;

  const off = await send("PATCH", "/api/users/2/deactivate", { token });
  assert.equal(off.status, 200);
  assert.equal(off.body.data.isActive, false);
  assert.equal(userRow(2).tokenVersion, before + 1);
  assert.equal((await login("manager@shop.com", ADMIN_PASSWORD)).status, 401);

  const on = await send("PATCH", "/api/users/2/activate", { token });
  assert.equal(on.status, 200);
  assert.equal((await login("manager@shop.com", ADMIN_PASSWORD)).status, 200);
});

// ---- Force a password reset ----------------------------------------------------------
test("a forced reset logs the user out everywhere and sets a temporary password", async () => {
  const token = await adminToken();
  const manager = (await login("manager@shop.com", ADMIN_PASSWORD)).body.data;

  const res = await send("POST", "/api/users/2/reset-password", { token });
  assert.equal(res.status, 200);
  const { temporaryPassword, user } = res.body.data;
  assert.equal(user.mustChangePassword, true);
  assert.match(temporaryPassword, /^[A-Za-z0-9_-]{16}$/);

  // Logged out everywhere, at once.
  assert.equal(
    (await send("GET", "/api/auth/profile", { token: manager.accessToken }))
      .status,
    401,
  );
  assert.equal(
    (
      await send("POST", "/api/auth/refresh", {
        body: { refreshToken: manager.refreshToken },
      })
    ).status,
    401,
  );
  assert.ok(
    db.state.refreshTokens
      .filter((t) => t.userId === 2)
      .every((t) => t.revokedAt),
  );

  // The old password is gone; the temporary one works but must be changed.
  assert.equal((await login("manager@shop.com", ADMIN_PASSWORD)).status, 401);
  const relogin = await login("manager@shop.com", temporaryPassword);
  assert.equal(relogin.status, 200);
  assert.equal(relogin.body.data.user.mustChangePassword, true);
});

test("a forced reset: not on yourself (409), unknown user (404)", async () => {
  const token = await adminToken();

  assert.equal(
    (await send("POST", "/api/users/1/reset-password", { token })).status,
    409,
  );
  assert.equal(
    (await send("POST", "/api/users/99/reset-password", { token })).status,
    404,
  );
  assert.ok(await bcrypt.compare(ADMIN_PASSWORD, userRow(1).password));
});
