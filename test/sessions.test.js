// Revocable sessions: an admin can cut off a user's access immediately.
//
// - access token: 15 minutes, carries only sub + tokenVersion
// - refresh token: stored hashed, rotated on every use, reuse is detected
// - POST /auth/refresh and POST /auth/logout
// - the auth middleware loads the user and refuses inactive users and
//   tokens with an old tokenVersion
// - bcrypt cost 12; emails are trimmed and lower-cased
//
// Integration tests: real Express app over HTTP, real bcrypt and JWTs,
// and a fake Prisma client that keeps users and refresh tokens in memory.

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");

const TEST_SECRET = "test-only-secret";
process.env.JWT_SECRET = TEST_SECRET;
process.env.LOGIN_RATE_LIMIT_MAX = "1000"; // these tests log in many times

// ---- Fake Prisma: users, roles and refresh tokens in memory ----------------
let users;
let refreshTokens;

const ROLES = {
  1: { id: 1, name: "ADMIN" },
  2: { id: 2, name: "MANAGER" },
  3: { id: 3, name: "STAFF" },
};

const matches = (row, where = {}) =>
  Object.entries(where).every(([key, value]) => row[key] === value);

// Applies Prisma-style data, including { increment: n }.
const applyData = (row, data) => {
  for (const [key, value] of Object.entries(data)) {
    row[key] =
      value && typeof value === "object" && "increment" in value
        ? row[key] + value.increment
        : value;
  }
};

// Like Prisma's select / include for a user row.
const shapeUser = (row, { select, include } = {}) => {
  const withRole = { ...row, roles: ROLES[row.role_id] ?? null };
  if (!select) return include?.roles ? withRole : { ...row };
  const out = {};
  for (const key of Object.keys(select))
    if (select[key]) out[key] = withRole[key];
  return out;
};

const notFound = () =>
  Object.assign(new Error("Record not found"), { code: "P2025" });

const fakeModels = {
  user: {
    findUnique: async ({ where, select, include }) => {
      const row = users.find((u) => matches(u, where));
      return row ? shapeUser(row, { select, include }) : null;
    },
    create: async ({ data, include, select }) => {
      const row = {
        id: users.length + 1,
        isActive: true,
        tokenVersion: 0,
        mustChangePassword: false,
        // set by the business-scope extension in the real client
        businessId: 1,
        ...data,
      };
      users.push(row);
      return shapeUser(row, { select, include });
    },
    update: async ({ where, data, select }) => {
      const row = users.find((u) => matches(u, where));
      if (!row) throw notFound();
      applyData(row, data);
      return shapeUser(row, { select });
    },
  },
  role: {
    findUnique: async ({ where }) =>
      Object.values(ROLES).find((r) => r.name === where.name) ?? null,
  },
  refreshToken: {
    create: async ({ data }) => {
      const row = {
        id: refreshTokens.length + 1,
        revokedAt: null,
        createdAt: new Date(),
        ...data,
      };
      refreshTokens.push(row);
      return row;
    },
    findUnique: async ({ where, include, select }) => {
      const row = refreshTokens.find((t) => matches(t, where));
      if (!row) return null;
      if (select)
        return Object.fromEntries(Object.keys(select).map((k) => [k, row[k]]));
      if (include?.user) {
        return {
          ...row,
          user: shapeUser(
            users.find((u) => u.id === row.userId),
            include.user,
          ),
        };
      }
      return { ...row };
    },
    updateMany: async ({ where, data }) => {
      const rows = refreshTokens.filter((t) => matches(t, where));
      rows.forEach((row) => applyData(row, data));
      return { count: rows.length };
    },
  },
  // Audit rows written by the user changes (test/auditLogs.test.js checks them).
  auditLog: { create: async ({ data }) => data },
  // SELECT id FROM "users" WHERE id = $1 FOR UPDATE (recordLocks.lockUser).
  $queryRaw: async (_sql, id) =>
    users.some((u) => u.id === id) ? [{ id }] : [],
};

const fakePrisma = {
  ...fakeModels,
  $transaction: async (fn) => fn(fakeModels),
};

const prismaPath = path.join(__dirname, "..", "src", "config", "prisma.js");
require.cache[prismaPath] = {
  id: prismaPath,
  filename: prismaPath,
  loaded: true,
  exports: fakePrisma,
};

const app = require("../src/app");
const { BCRYPT_COST } = require("../src/services/authService");

// ---- Server and helpers -----------------------------------------------------
let server;
let baseUrl;

before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

const PASSWORD = "correct-horse-9";
let passwordHash; // computed once: bcrypt at cost 12 is slow on purpose

beforeEach(async () => {
  passwordHash ??= await bcrypt.hash(PASSWORD, BCRYPT_COST);
  users = [
    {
      id: 1,
      name: "Admin",
      email: "admin@shop.com",
      password: passwordHash,
      role_id: 1,
      isActive: true,
      tokenVersion: 0,
      businessId: 1,
    },
    {
      id: 2,
      name: "Leaving Staff",
      email: "staff@shop.com",
      password: passwordHash,
      role_id: 3,
      isActive: true,
      tokenVersion: 0,
      businessId: 1,
    },
  ];
  refreshTokens = [];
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

const login = async (email, password = PASSWORD) => {
  const res = await send("POST", "/api/auth/login", {
    body: { email, password },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.data;
};

const refresh = (refreshToken) =>
  send("POST", "/api/auth/refresh", { body: { refreshToken } });
const profile = (token) => send("GET", "/api/auth/profile", { token });
const sha256 = (value) =>
  crypto.createHash("sha256").update(value).digest("hex");

// ---- Access token -------------------------------------------------------------
test("login returns a 15-minute access token carrying only sub, tokenVersion and businessId", async () => {
  const data = await login("staff@shop.com");

  const payload = jwt.verify(data.accessToken, TEST_SECRET);
  assert.deepEqual(Object.keys(payload).sort(), [
    "businessId",
    "exp",
    "iat",
    "sub",
    "tokenVersion",
  ]);
  assert.equal(payload.sub, "2");
  assert.equal(payload.tokenVersion, 0);
  assert.equal(payload.businessId, 1);
  assert.equal(payload.exp - payload.iat, 15 * 60);
  assert.equal(data.expiresIn, 900);

  // The response never contains the password hash or the token version.
  assert.equal(data.user.password, undefined);
  assert.equal(data.user.tokenVersion, undefined);
});

test("the role comes from the database, not from the token", async () => {
  const { accessToken } = await login("staff@shop.com");
  users[1].role_id = 2; // promoted to MANAGER after logging in

  const res = await profile(accessToken);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.role, "MANAGER");
  assert.equal(res.body.data.id, 2);
});

test("old-style, expired, unsigned and wrongly signed tokens are refused", async () => {
  const tokens = {
    oldStyle: jwt.sign({ id: 1, role: "ADMIN" }, TEST_SECRET), // before this change
    // correctly signed, but from before businesses: no businessId claim
    noBusiness: jwt.sign({ sub: "1", tokenVersion: 0 }, TEST_SECRET, {
      expiresIn: 900,
    }),
    // correctly signed, but naming a business the user does not belong to
    otherBusiness: jwt.sign(
      { sub: "1", tokenVersion: 0, businessId: 2 },
      TEST_SECRET,
      { expiresIn: 900 },
    ),
    expired: jwt.sign({ sub: "1", tokenVersion: 0 }, TEST_SECRET, {
      expiresIn: -10,
    }),
    unsigned: jwt.sign({ sub: "1", tokenVersion: 0 }, null, {
      algorithm: "none",
    }),
    wrongSecret: jwt.sign(
      { sub: "1", tokenVersion: 0 },
      "someone-elses-secret",
    ),
  };

  for (const [name, token] of Object.entries(tokens)) {
    const res = await profile(token);
    assert.equal(res.status, 401, name);
    assert.equal(res.body.error.code, "UNAUTHORIZED", name);
  }
});

// ---- Refresh token: hashed, rotated, reuse detected ---------------------------
test("the refresh token is stored only as a SHA-256 hash", async () => {
  const { refreshToken } = await login("staff@shop.com");

  assert.match(refreshToken, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(refreshTokens.length, 1);
  assert.equal(refreshTokens[0].tokenHash, sha256(refreshToken));
  assert.ok(
    !JSON.stringify(refreshTokens).includes(refreshToken),
    "raw token must not be stored",
  );
  assert.ok(refreshTokens[0].expiresAt > new Date());
});

test("POST /auth/refresh rotates: new pair returned, old token revoked", async () => {
  const first = await login("staff@shop.com");

  const res = await refresh(first.refreshToken);
  assert.equal(res.status, 200);
  const second = res.body.data;
  assert.notEqual(second.refreshToken, first.refreshToken);
  assert.equal((await profile(second.accessToken)).status, 200);

  // Same login (family), old one revoked, new one active.
  assert.equal(refreshTokens.length, 2);
  assert.equal(refreshTokens[0].familyId, refreshTokens[1].familyId);
  assert.ok(refreshTokens[0].revokedAt instanceof Date);
  assert.equal(refreshTokens[1].revokedAt, null);
});

test("reusing a refresh token revokes the whole login (theft detection)", async () => {
  const first = await login("staff@shop.com");
  const second = (await refresh(first.refreshToken)).body.data; // real user rotates

  const replay = await refresh(first.refreshToken); // attacker replays the old one
  assert.equal(replay.status, 401);
  assert.match(replay.body.error.message, /already used/);

  // The newest token from that login is now dead too.
  assert.equal((await refresh(second.refreshToken)).status, 401);
  assert.ok(refreshTokens.every((t) => t.revokedAt));
});

test("reuse revokes only that login, not the user's other devices", async () => {
  const phone = await login("staff@shop.com");
  const laptop = await login("staff@shop.com");
  await refresh(phone.refreshToken);
  await refresh(phone.refreshToken); // reuse on the phone's login

  assert.equal((await refresh(laptop.refreshToken)).status, 200);
});

test("two refreshes with the same token at once: only one succeeds", async () => {
  const { refreshToken } = await login("staff@shop.com");

  const results = await Promise.all([
    refresh(refreshToken),
    refresh(refreshToken),
  ]);
  const statuses = results.map((r) => r.status).sort();
  assert.deepEqual(statuses, [200, 401]);
});

test("a refresh racing another one cannot both succeed (conditional revoke)", async () => {
  const { refreshToken } = await login("staff@shop.com");
  assert.equal((await refresh(refreshToken)).status, 200);

  // Simulate the race: this request read the token BEFORE the other one
  // revoked it, so it still looks unused.
  const realFind = fakeModels.refreshToken.findUnique;
  fakeModels.refreshToken.findUnique = async (args) => {
    const row = await realFind(args);
    return row && { ...row, revokedAt: null };
  };
  try {
    const late = await refresh(refreshToken);
    assert.equal(late.status, 401);
  } finally {
    fakeModels.refreshToken.findUnique = realFind;
  }
  assert.ok(
    refreshTokens.every((t) => t.revokedAt),
    "the whole login is revoked",
  );
});

test("an unknown or expired refresh token is refused", async () => {
  const unknown = await refresh(crypto.randomBytes(32).toString("base64url"));
  assert.equal(unknown.status, 401);

  const { refreshToken } = await login("staff@shop.com");
  refreshTokens[0].expiresAt = new Date(Date.now() - 1000);
  const expired = await refresh(refreshToken);
  assert.equal(expired.status, 401);
  assert.match(expired.body.error.message, /expired/);
});

test("refresh and logout bodies are checked by Zod (400)", async () => {
  for (const url of ["/api/auth/refresh", "/api/auth/logout"]) {
    for (const body of [{}, { refreshToken: "short" }, { refreshToken: 42 }]) {
      const res = await send("POST", url, { body });
      assert.equal(res.status, 400, `${url} ${JSON.stringify(body)}`);
      assert.equal(res.body.error.code, "VALIDATION_ERROR");
      assert.equal(res.body.error.details[0].field, "refreshToken");
    }
  }
});

// ---- Logout -------------------------------------------------------------------
test("POST /auth/logout revokes the refresh token; logging out twice is fine", async () => {
  const { refreshToken } = await login("staff@shop.com");

  const res = await send("POST", "/api/auth/logout", {
    body: { refreshToken },
  });
  assert.equal(res.status, 204);
  assert.equal((await refresh(refreshToken)).status, 401);

  const again = await send("POST", "/api/auth/logout", {
    body: { refreshToken },
  });
  assert.equal(again.status, 204);
});

// ---- Admin revokes access ------------------------------------------------------
test("deactivating a user cuts off their access immediately", async () => {
  const staff = await login("staff@shop.com");
  const admin = await login("admin@shop.com");
  assert.equal((await profile(staff.accessToken)).status, 200);

  const res = await send("PATCH", "/api/users/2/deactivate", {
    token: admin.accessToken,
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.isActive, false);
  assert.equal(res.body.data.tokenVersion, undefined);
  // Every refresh token they had is revoked in the database right away.
  assert.ok(
    refreshTokens.filter((t) => t.userId === 2).every((t) => t.revokedAt),
  );

  // Their still-unexpired access token stops working on the next request,
  const blocked = await profile(staff.accessToken);
  assert.equal(blocked.status, 401);
  // they cannot get a new one with their refresh token,
  assert.equal((await refresh(staff.refreshToken)).status, 401);
  // and they cannot log in again.
  const relogin = await send("POST", "/api/auth/login", {
    body: { email: "staff@shop.com", password: PASSWORD },
  });
  assert.equal(relogin.status, 401);
  assert.match(relogin.body.error.message, /deactivated/);

  // The admin's own session is untouched.
  assert.equal((await profile(admin.accessToken)).status, 200);
});

test("an inactive user is refused even with a current tokenVersion", async () => {
  const { accessToken } = await login("staff@shop.com");
  users[1].isActive = false; // e.g. switched off directly in the database

  const res = await profile(accessToken);
  assert.equal(res.status, 401);
  assert.match(res.body.error.message, /deactivated/);
});

test("a token with an old tokenVersion is refused even for an active user", async () => {
  const { accessToken } = await login("staff@shop.com");
  users[1].tokenVersion = 1; // e.g. deactivated, then re-activated

  const res = await profile(accessToken);
  assert.equal(res.status, 401);
  assert.match(res.body.error.message, /revoked/);
});

test("a re-activated user can log in again, but old tokens stay dead", async () => {
  const staff = await login("staff@shop.com");
  const admin = await login("admin@shop.com");
  await send("PATCH", "/api/users/2/deactivate", { token: admin.accessToken });

  const res = await send("PATCH", "/api/users/2/activate", {
    token: admin.accessToken,
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.isActive, true);

  assert.equal((await profile(staff.accessToken)).status, 401);
  const fresh = await login("staff@shop.com");
  assert.equal((await profile(fresh.accessToken)).status, 200);
});

test("only an ADMIN can deactivate, not themselves, and only existing users", async () => {
  const staff = await login("staff@shop.com");
  const admin = await login("admin@shop.com");

  const asStaff = await send("PATCH", "/api/users/1/deactivate", {
    token: staff.accessToken,
  });
  assert.equal(asStaff.status, 403);

  const self = await send("PATCH", "/api/users/1/deactivate", {
    token: admin.accessToken,
  });
  assert.equal(self.status, 409);

  const unknown = await send("PATCH", "/api/users/999/deactivate", {
    token: admin.accessToken,
  });
  assert.equal(unknown.status, 404);

  assert.ok(users.every((u) => u.isActive));
});

// ---- Passwords and emails -------------------------------------------------------
// Accounts are created by an admin (POST /api/users); see test/userAdmin.test.js.
const createAsAdmin = async (body) => {
  const admin = await login("admin@shop.com");
  return send("POST", "/api/users", { token: admin.accessToken, body });
};

test("new passwords are hashed with bcrypt cost 12", async () => {
  const res = await createAsAdmin({
    name: "New",
    email: "new@shop.com",
    role: "STAFF",
  });
  assert.equal(res.status, 201);
  assert.equal(bcrypt.getRounds(users[2].password), 12);
  assert.equal(res.body.data.user.password, undefined);
});

test("an old cost-10 hash is upgraded to cost 12 at the next login", async () => {
  users[1].password = await bcrypt.hash(PASSWORD, 10);

  await login("staff@shop.com");
  assert.equal(bcrypt.getRounds(users[1].password), 12);
  assert.ok(await bcrypt.compare(PASSWORD, users[1].password));
});

test("emails are trimmed and lower-cased when created and at login", async () => {
  const res = await createAsAdmin({
    name: "Ana",
    email: "  Ana@Shop.COM ",
    role: "STAFF",
  });
  assert.equal(res.status, 201);
  assert.equal(users[2].email, "ana@shop.com");

  const data = await login(" ANA@shop.com", res.body.data.temporaryPassword);
  assert.equal(data.user.email, "ana@shop.com");
});

test("wrong email and wrong password get the same 401 message", async () => {
  const wrongEmail = await send("POST", "/api/auth/login", {
    body: { email: "nobody@shop.com", password: PASSWORD },
  });
  const wrongPassword = await send("POST", "/api/auth/login", {
    body: { email: "staff@shop.com", password: "not-the-password" },
  });

  assert.equal(wrongEmail.status, 401);
  assert.equal(wrongPassword.status, 401);
  assert.equal(wrongEmail.body.error.message, wrongPassword.body.error.message);
  assert.equal(refreshTokens.length, 0);
});
