// Smoke test for accounts and login sessions, run against a REAL running
// server (staging, or a local one). It only uses the HTTP API.
//
//   SMOKE_BASE_URL=https://staging.example.com \
//   SMOKE_ADMIN_EMAIL=admin@example.com SMOKE_ADMIN_PASSWORD=... \
//   npm run smoke:auth
//
// Instead of the admin email/password you can give SMOKE_ADMIN_TOKEN
// (an admin access token).
//
// What it does, as the admin: creates a throwaway STAFF user
// (smoke-<time>@example.com) and checks the temporary-password flow, login,
// token contents, refresh rotation, reuse detection, logout, role change,
// forced password reset, and deactivation. At the end the throwaway user is
// left DEACTIVATED (the API has no delete), so it can never be used.
// Exits with code 1 if any check fails.

const baseUrl = (process.env.SMOKE_BASE_URL || "").replace(/\/+$/, "");
if (!baseUrl) {
  console.error(
    "Set SMOKE_BASE_URL, e.g. SMOKE_BASE_URL=https://staging.example.com",
  );
  process.exit(2);
}

const email = `smoke-${Date.now()}@example.com`;
const ownPassword = `smoke-${Math.random().toString(36).slice(2)}-Aa1`;
const results = [];

const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.info(
    `${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  (${detail})`}`,
  );
};

const call = async (method, path, { token, body } = {}) => {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text.slice(0, 200) };
  }
  return {
    status: res.status,
    headers: { "retry-after": res.headers.get("retry-after") },
    body: json,
  };
};

// Login is limited to 5 attempts per minute per email; this script logs the
// throwaway user in more often, so on 429 it waits as told and tries again.
const login = async (user, pass) => {
  for (let attempt = 1; ; attempt++) {
    const res = await call("POST", "/auth/login", {
      body: { email: user, password: pass },
    });
    if (res.status !== 429 || attempt === 3) return res;
    const waitSeconds = Number(res.headers?.["retry-after"]) || 60;
    console.info(`      (login rate limit reached, waiting ${waitSeconds}s)`);
    await new Promise((resolve) => setTimeout(resolve, waitSeconds * 1000));
  }
};
const refresh = (refreshToken) =>
  call("POST", "/auth/refresh", { body: { refreshToken } });
const profile = (token) => call("GET", "/auth/profile", { token });

const claimsOf = (jwt) =>
  JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString());

const getAdminToken = async () => {
  if (process.env.SMOKE_ADMIN_TOKEN) return process.env.SMOKE_ADMIN_TOKEN;
  const { SMOKE_ADMIN_EMAIL, SMOKE_ADMIN_PASSWORD } = process.env;
  if (!SMOKE_ADMIN_EMAIL || !SMOKE_ADMIN_PASSWORD) return null;
  const res = await login(SMOKE_ADMIN_EMAIL, SMOKE_ADMIN_PASSWORD);
  return res.status === 200 ? res.body.data.accessToken : null;
};

let userId;
let adminToken;

const main = async () => {
  console.info(`Smoke-testing accounts and sessions on ${baseUrl}\n`);

  const health = await call("GET", "/healthroutes");
  check(
    "server is up (GET /api/healthroutes)",
    health.status === 200,
    `status ${health.status}`,
  );

  adminToken = await getAdminToken();
  if (!adminToken) {
    check(
      "admin login (SMOKE_ADMIN_EMAIL/PASSWORD or SMOKE_ADMIN_TOKEN)",
      false,
      "no admin token",
    );
    return;
  }
  const admin = await profile(adminToken);
  check(
    "admin token works",
    admin.status === 200 && admin.body.data.role === "ADMIN",
    `status ${admin.status}`,
  );

  // 1. No public sign-up; old admin list is gone.
  check(
    "public /auth/register is gone (404)",
    (await call("POST", "/auth/register", { body: {} })).status === 404,
  );
  check(
    "/api/admin/users is gone (404)",
    (await call("GET", "/admin/users", { token: adminToken })).status === 404,
  );
  check(
    "GET /api/users lists users (200)",
    (await call("GET", "/users", { token: adminToken })).status === 200,
  );

  // 2. Admin creates a user: temporary password, must be changed first.
  const created = await call("POST", "/users", {
    token: adminToken,
    body: {
      name: "Smoke Test",
      email: `  ${email.toUpperCase()} `,
      role: "STAFF",
    },
  });
  userId = created.body?.data?.user?.id;
  const temporaryPassword = created.body?.data?.temporaryPassword;
  check(
    "admin creates a STAFF user (201)",
    created.status === 201 && Boolean(temporaryPassword),
    `status ${created.status}`,
  );
  check(
    "email stored trimmed and lower-cased",
    created.body?.data?.user?.email === email,
  );
  if (!userId) throw new Error("cannot continue without the throwaway user");

  const t = await login(email, temporaryPassword);
  check(
    "login with the temporary password (200)",
    t.status === 200,
    `status ${t.status}`,
  );
  check(
    "login says mustChangePassword",
    t.body?.data?.user?.mustChangePassword === true,
  );
  const gated = await call("GET", "/sales", { token: t.body.data.accessToken });
  check(
    "other routes refused until changed (403 PASSWORD_CHANGE_REQUIRED)",
    gated.body?.error?.code === "PASSWORD_CHANGE_REQUIRED",
    `status ${gated.status}`,
  );

  const changed = await call("POST", "/auth/change-password", {
    token: t.body.data.accessToken,
    body: { currentPassword: temporaryPassword, newPassword: ownPassword },
  });
  check(
    "user changes the password (200)",
    changed.status === 200,
    `status ${changed.status}`,
  );
  check(
    "token from before the change is dead (401)",
    (await profile(t.body.data.accessToken)).status === 401,
  );

  // 3. Sessions: 15-minute token with only sub + tokenVersion, rotation, reuse, logout.
  const a = await login(email, ownPassword);
  check(
    "login with the new password (200)",
    a.status === 200,
    `status ${a.status}`,
  );
  const first = a.body.data;
  const claims = claimsOf(first.accessToken);
  check(
    "access token carries only sub and tokenVersion",
    Object.keys(claims).sort().join() === "exp,iat,sub,tokenVersion",
    Object.keys(claims).join(),
  );
  check(
    "access token lasts 15 minutes",
    claims.exp - claims.iat === 900,
    `${claims.exp - claims.iat}s`,
  );
  check(
    "user can now use the app (GET /api/sales 200)",
    (await call("GET", "/sales", { token: first.accessToken })).status === 200,
  );

  const r1 = await refresh(first.refreshToken);
  check(
    "refresh returns a new pair (200)",
    r1.status === 200 && r1.body.data.refreshToken !== first.refreshToken,
    `status ${r1.status}`,
  );
  check(
    "reusing the old refresh token is refused (401)",
    (await refresh(first.refreshToken)).status === 401,
  );
  check(
    "after reuse, the newest token of that login is dead too (401)",
    r1.status === 200 &&
      (await refresh(r1.body.data.refreshToken)).status === 401,
  );

  const c = (await login(email, ownPassword)).body.data;
  check(
    "logout (204)",
    (
      await call("POST", "/auth/logout", {
        body: { refreshToken: c.refreshToken },
      })
    ).status === 204,
  );
  check(
    "refresh after logout is refused (401)",
    (await refresh(c.refreshToken)).status === 401,
  );

  // 4. Role change applies on the next request, without a new login.
  const d = (await login(email, ownPassword)).body.data;
  const role = await call("PATCH", `/users/${userId}/role`, {
    token: adminToken,
    body: { role: "MANAGER" },
  });
  check(
    "admin changes the role to MANAGER (200)",
    role.status === 200,
    `status ${role.status}`,
  );
  check(
    "new role applies at once",
    (await profile(d.accessToken)).body?.data?.role === "MANAGER",
  );
  check(
    "admin cannot change their own role (409)",
    (
      await call("PATCH", `/users/${admin.body.data.id}/role`, {
        token: adminToken,
        body: { role: "STAFF" },
      })
    ).status === 409,
  );

  // 5. Forced password reset.
  const reset = await call("POST", `/users/${userId}/reset-password`, {
    token: adminToken,
  });
  check(
    "admin forces a password reset (200)",
    reset.status === 200 && Boolean(reset.body.data.temporaryPassword),
    `status ${reset.status}`,
  );
  check(
    "user is logged out at once (401)",
    (await profile(d.accessToken)).status === 401,
  );
  check(
    "their refresh token is dead (401)",
    (await refresh(d.refreshToken)).status === 401,
  );
  check(
    "their old password no longer works (401)",
    (await login(email, ownPassword)).status === 401,
  );
  const e = await login(email, reset.body.data.temporaryPassword);
  check(
    "the new temporary password works and must be changed",
    e.status === 200 && e.body.data.user.mustChangePassword === true,
  );

  // 6. Deactivate / reactivate.
  const deact = await call("PATCH", `/users/${userId}/deactivate`, {
    token: adminToken,
  });
  check(
    "admin deactivates the user (200)",
    deact.status === 200 && deact.body.data.isActive === false,
    `status ${deact.status}`,
  );
  check(
    "their access token is refused at once (401)",
    (await profile(e.body.data.accessToken)).status === 401,
  );
  check(
    "they cannot log in (401)",
    (await login(email, reset.body.data.temporaryPassword)).status === 401,
  );
  check(
    "an admin cannot deactivate themselves (409)",
    (
      await call("PATCH", `/users/${admin.body.data.id}/deactivate`, {
        token: adminToken,
      })
    ).status === 409,
  );
  const act = await call("PATCH", `/users/${userId}/activate`, {
    token: adminToken,
  });
  check(
    "admin re-activates the user (200)",
    act.status === 200 && act.body.data.isActive === true,
    `status ${act.status}`,
  );
  check(
    "they can log in again (200)",
    (await login(email, reset.body.data.temporaryPassword)).status === 200,
  );
  check(
    "the admin's own session still works",
    (await profile(adminToken)).status === 200,
  );
};

main()
  .catch((error) => check("smoke test ran to the end", false, error.message))
  .finally(async () => {
    if (userId && adminToken) {
      const cleanup = await call("PATCH", `/users/${userId}/deactivate`, {
        token: adminToken,
      });
      console.info(
        `\nThrowaway user ${email} (id ${userId}) left deactivated: ${cleanup.status === 200 ? "yes" : "NO"}`,
      );
    }
    const failed = results.filter((r) => !r.ok).length;
    console.info(`\n${results.length - failed} passed, ${failed} failed`);
    process.exitCode = failed ? 1 : 0;
  });
