// Smoke test for login sessions, run against a REAL running server
// (staging, or a local one). It only uses the HTTP API.
//
//   SMOKE_BASE_URL=https://staging.example.com \
//   SMOKE_ADMIN_EMAIL=admin@example.com SMOKE_ADMIN_PASSWORD=... \
//   npm run smoke:sessions
//
// Instead of the admin email/password you can give SMOKE_ADMIN_TOKEN
// (an admin access token).
//
// What it does: registers a throwaway STAFF user (smoke-<time>@example.com),
// checks login, token contents, refresh rotation, reuse detection, logout,
// and that deactivating the user cuts off access at once. At the end the
// throwaway user is left DEACTIVATED (the API has no delete), so it can
// never be used. Exits with code 1 if any check fails.

const baseUrl = (process.env.SMOKE_BASE_URL || "").replace(/\/+$/, "");
if (!baseUrl) {
  console.error("Set SMOKE_BASE_URL, e.g. SMOKE_BASE_URL=https://staging.example.com");
  process.exit(2);
}

const email = `smoke-${Date.now()}@example.com`;
const password = `smoke-${Math.random().toString(36).slice(2)}-Aa1`;
const results = [];

const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.info(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  (${detail})`}`);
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
  return { status: res.status, body: json };
};

const login = (user, pass) => call("POST", "/auth/login", { body: { email: user, password: pass } });
const refresh = (refreshToken) => call("POST", "/auth/refresh", { body: { refreshToken } });
const profile = (token) => call("GET", "/auth/profile", { token });

const claimsOf = (jwt) => JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString());

const getAdminToken = async () => {
  if (process.env.SMOKE_ADMIN_TOKEN) return process.env.SMOKE_ADMIN_TOKEN;
  const { SMOKE_ADMIN_EMAIL, SMOKE_ADMIN_PASSWORD } = process.env;
  if (!SMOKE_ADMIN_EMAIL || !SMOKE_ADMIN_PASSWORD) return null;
  const res = await login(SMOKE_ADMIN_EMAIL, SMOKE_ADMIN_PASSWORD);
  return res.status === 200 ? res.body.data.accessToken : null;
};

const main = async () => {
  console.info(`Smoke-testing sessions on ${baseUrl}\n`);

  const health = await call("GET", "/healthroutes");
  check("server is up (GET /api/healthroutes)", health.status === 200, `status ${health.status}`);

  // 1. Register: email is trimmed + lower-cased.
  const reg = await call("POST", "/auth/register", {
    body: { name: "Smoke Test", email: `  ${email.toUpperCase()} `, password },
  });
  const userId = reg.body?.data?.id;
  check("register a throwaway user (201)", reg.status === 201, `status ${reg.status}`);
  check("email stored trimmed and lower-cased", reg.body?.data?.email === email, reg.body?.data?.email);
  if (!userId) throw new Error("cannot continue without the throwaway user");

  // 2. Login: 15-minute access token with only sub + tokenVersion.
  const a = await login(email, password);
  check("login (200)", a.status === 200, `status ${a.status}`);
  const first = a.body.data;
  const claims = claimsOf(first.accessToken);
  check(
    "access token carries only sub and tokenVersion",
    Object.keys(claims).sort().join() === "exp,iat,sub,tokenVersion",
    Object.keys(claims).join()
  );
  check("access token lasts 15 minutes", claims.exp - claims.iat === 900, `${claims.exp - claims.iat}s`);
  check("refresh token returned", /^[A-Za-z0-9_-]{43}$/.test(first.refreshToken || ""));
  check("login response has no password", first.user && first.user.password === undefined);
  check("access token works (GET /auth/profile 200)", (await profile(first.accessToken)).status === 200);

  // 3. Refresh rotates; reusing the old token kills the whole login.
  const r1 = await refresh(first.refreshToken);
  check("refresh returns a new pair (200)", r1.status === 200 && r1.body.data.refreshToken !== first.refreshToken, `status ${r1.status}`);
  check("reusing the old refresh token is refused (401)", (await refresh(first.refreshToken)).status === 401);
  check(
    "after reuse, the newest token of that login is dead too (401)",
    r1.status === 200 && (await refresh(r1.body.data.refreshToken)).status === 401
  );

  // 4. Logout.
  const c = (await login(email, password)).body.data;
  const out = await call("POST", "/auth/logout", { body: { refreshToken: c.refreshToken } });
  check("logout (204)", out.status === 204, `status ${out.status}`);
  check("refresh after logout is refused (401)", (await refresh(c.refreshToken)).status === 401);
  check("bad refresh body is a 400", (await call("POST", "/auth/refresh", { body: {} })).status === 400);

  // 5. Admin revokes access.
  const adminToken = await getAdminToken();
  if (!adminToken) {
    check("admin credentials given (SMOKE_ADMIN_EMAIL/PASSWORD or SMOKE_ADMIN_TOKEN)", false, "deactivation not tested");
    return;
  }
  const admin = await profile(adminToken);
  check("admin token works", admin.status === 200 && admin.body.data.role === "ADMIN", `status ${admin.status}`);

  const d = (await login(email, password)).body.data;
  const deact = await call("PATCH", `/users/${userId}/deactivate`, { token: adminToken });
  check("admin deactivates the user (200)", deact.status === 200 && deact.body.data.isActive === false, `status ${deact.status}`);
  check("their unexpired access token is refused at once (401)", (await profile(d.accessToken)).status === 401);
  check("their refresh token is refused (401)", (await refresh(d.refreshToken)).status === 401);
  check("they cannot log in (401)", (await login(email, password)).status === 401);
  check(
    "an admin cannot deactivate themselves (409)",
    (await call("PATCH", `/users/${admin.body.data.id}/deactivate`, { token: adminToken })).status === 409
  );
  check("the admin's own session still works", (await profile(adminToken)).status === 200);

  // 6. Re-activate, then leave the throwaway user deactivated.
  const act = await call("PATCH", `/users/${userId}/activate`, { token: adminToken });
  check("admin re-activates the user (200)", act.status === 200 && act.body.data.isActive === true, `status ${act.status}`);
  check("the old access token stays dead (401)", (await profile(d.accessToken)).status === 401);
  check("they can log in again (200)", (await login(email, password)).status === 200);

  const cleanup = await call("PATCH", `/users/${userId}/deactivate`, { token: adminToken });
  console.info(`\nThrowaway user ${email} (id ${userId}) left deactivated: ${cleanup.status === 200 ? "yes" : "NO"}`);
};

main()
  .catch((error) => check("smoke test ran to the end", false, error.message))
  .finally(() => {
    const failed = results.filter((r) => !r.ok).length;
    console.info(`\n${results.length - failed} passed, ${failed} failed`);
    process.exitCode = failed ? 1 : 0;
  });
