// Common web attacks are blocked by default:
// helmet headers, CORS allow-list, 100kb JSON limit, rate limits on login
// (per IP + email) and on the whole API (per IP), and trust proxy.
//
// Goes through the real Express app over HTTP, with a fake Prisma client.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

// Settings for this test file, set BEFORE the app loads its config.
const ALLOWED_ORIGIN = "https://app.biztrack.example";
process.env.CORS_ORIGINS = `${ALLOWED_ORIGIN}, https://admin.biztrack.example/`;
process.env.TRUST_PROXY = "1"; // one proxy in front, like most hosts
process.env.API_RATE_LIMIT_MAX = "30";
process.env.JWT_SECRET = "test-only-secret";

// ---- Fake Prisma: no user exists, so every login is a 401 -----------------
const prismaPath = path.join(__dirname, "..", "src", "config", "prisma.js");
require.cache[prismaPath] = {
  id: prismaPath,
  filename: prismaPath,
  loaded: true,
  exports: {
    users: { findUnique: async () => null },
    product: { findMany: async () => [] },
  },
};

const app = require("../src/app");
const { loadSecurityConfig } = require("../src/config/security");

let server;
let baseUrl;

before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

// Each test uses its own fake client IP, so rate-limit budgets don't mix.
let ipCounter = 0;
const newClientIp = () => `203.0.113.${++ipCounter}`;

const send = (method, url, { ip = newClientIp(), headers = {}, body } = {}) =>
  fetch(baseUrl + url, {
    method,
    headers: {
      "X-Forwarded-For": ip,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body:
      body === undefined
        ? undefined
        : typeof body === "string"
          ? body
          : JSON.stringify(body),
  });

const login = (ip, email) =>
  send("POST", "/api/auth/login", {
    ip,
    body: { email, password: "wrong-password" },
  });

// ---- helmet --------------------------------------------------------------------
test("helmet sets security headers and hides X-Powered-By", async () => {
  const res = await send("GET", "/api/healthroutes");

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("x-frame-options"), "SAMEORIGIN");
  assert.match(res.headers.get("strict-transport-security"), /max-age=/);
  assert.ok(res.headers.get("content-security-policy"));
  assert.equal(res.headers.get("x-powered-by"), null);
});

test("security headers are also on error responses", async () => {
  const res = await send("GET", "/api/does-not-exist");

  assert.equal(res.status, 404);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
});

// ---- CORS ----------------------------------------------------------------------
test("CORS allows a configured origin", async () => {
  const res = await send("GET", "/api/healthroutes", {
    headers: { Origin: ALLOWED_ORIGIN },
  });

  assert.equal(res.headers.get("access-control-allow-origin"), ALLOWED_ORIGIN);
});

test("CORS allows a configured origin written with a trailing slash in the config", async () => {
  const origin = "https://admin.biztrack.example";
  const res = await send("GET", "/api/healthroutes", {
    headers: { Origin: origin },
  });

  assert.equal(res.headers.get("access-control-allow-origin"), origin);
});

test("CORS gives no access to an origin that is not configured", async () => {
  for (const origin of [
    "https://evil.example",
    "http://app.biztrack.example",
    `${ALLOWED_ORIGIN}.evil.example`,
  ]) {
    const res = await send("GET", "/api/healthroutes", {
      headers: { Origin: origin },
    });
    assert.equal(res.headers.get("access-control-allow-origin"), null, origin);
  }
});

test("CORS preflight works for an allowed origin and not for others", async () => {
  const preflight = (origin) =>
    send("OPTIONS", "/api/products", {
      headers: {
        Origin: origin,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type,authorization",
      },
    });

  const allowed = await preflight(ALLOWED_ORIGIN);
  assert.equal(allowed.status, 204);
  assert.equal(
    allowed.headers.get("access-control-allow-origin"),
    ALLOWED_ORIGIN,
  );
  assert.match(
    allowed.headers.get("access-control-allow-headers"),
    /Authorization/,
  );

  const denied = await preflight("https://evil.example");
  assert.equal(denied.headers.get("access-control-allow-origin"), null);
});

test("requests without an Origin header (Postman, curl, servers) still work", async () => {
  const res = await send("GET", "/api/healthroutes");

  assert.equal(res.status, 200);
});

// ---- JSON body limit --------------------------------------------------------------
test("a JSON body over 100kb is refused with 413 in the usual error shape", async () => {
  const big = JSON.stringify({
    email: "a@example.com",
    password: "x".repeat(101 * 1024),
  });
  const res = await send("POST", "/api/auth/login", { body: big });

  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), {
    error: {
      code: "PAYLOAD_TOO_LARGE",
      message: "Request body is too large",
      details: null,
    },
  });
});

test("a JSON body under 100kb is read normally", async () => {
  const body = JSON.stringify({ email: "x".repeat(90 * 1024), password: "p" });
  const res = await send("POST", "/api/auth/login", { body });

  // Parsed fine, then refused by validation (400), not by the size limit.
  assert.equal(res.status, 400);
});

// ---- Login rate limit: 5 per minute per IP + email ---------------------------------
test("the 6th login attempt for the same IP + email within a minute is 429", async () => {
  const ip = newClientIp();

  for (let i = 1; i <= 5; i++) {
    const res = await login(ip, "owner@example.com");
    assert.equal(res.status, 401, `attempt ${i}`);
  }

  const blocked = await login(ip, "owner@example.com");
  assert.equal(blocked.status, 429);
  assert.deepEqual(await blocked.json(), {
    error: {
      code: "TOO_MANY_REQUESTS",
      message: "Too many login attempts. Please wait a minute and try again.",
      details: null,
    },
  });
  assert.ok(blocked.headers.get("retry-after"), "Retry-After header");
  assert.match(blocked.headers.get("ratelimit-policy"), /q=5; w=60/);
});

test("email case and spaces do not give extra login attempts", async () => {
  const ip = newClientIp();
  const spellings = [
    "boss@example.com",
    "BOSS@example.com",
    " Boss@Example.com ",
    "boss@EXAMPLE.com",
    "boss@example.com",
  ];

  for (const email of spellings) {
    assert.equal((await login(ip, email)).status, 401);
  }
  assert.equal((await login(ip, "BoSs@example.com")).status, 429);
});

test("another email from the same IP has its own login budget", async () => {
  const ip = newClientIp();
  for (let i = 0; i < 6; i++) await login(ip, "first@example.com");

  const res = await login(ip, "second@example.com");
  assert.equal(res.status, 401);
});

test("the same email from another IP has its own login budget", async () => {
  for (let i = 0; i < 6; i++) await login(newClientIp(), "shared@example.com");

  // Each IP above used 1 attempt, so none was blocked; now flood from one IP.
  const ip = newClientIp();
  for (let i = 0; i < 5; i++) await login(ip, "shared@example.com");
  assert.equal((await login(ip, "shared@example.com")).status, 429);
  assert.equal((await login(newClientIp(), "shared@example.com")).status, 401);
});

test("malformed login attempts are counted too", async () => {
  const ip = newClientIp();
  for (let i = 0; i < 5; i++) {
    const res = await send("POST", "/api/auth/login", {
      ip,
      body: { email: "victim@example.com" }, // no password -> 400
    });
    assert.equal(res.status, 400);
  }

  assert.equal((await login(ip, "victim@example.com")).status, 429);
});

// ---- General API rate limit (per IP) ------------------------------------------------
test("the whole API has its own limit per IP (429 after the limit)", async () => {
  const ip = newClientIp();

  for (let i = 1; i <= 30; i++) {
    const res = await send("GET", "/api/products", { ip }); // no token -> 401
    assert.equal(res.status, 401, `request ${i}`);
  }

  const blocked = await send("GET", "/api/products", { ip });
  assert.equal(blocked.status, 429);
  assert.equal(
    (await blocked.json()).error.message,
    "Too many requests. Please try again later.",
  );

  // Another client is not affected.
  assert.equal((await send("GET", "/api/products")).status, 401);
});

test("health checks are never rate limited", async () => {
  const ip = newClientIp();
  for (let i = 0; i < 35; i++) {
    assert.equal((await send("GET", "/api/healthroutes", { ip })).status, 200);
  }
});

test("responses show the API rate limit to clients", async () => {
  const res = await send("GET", "/api/products");

  assert.match(res.headers.get("ratelimit-policy"), /q=30/);
  assert.match(res.headers.get("ratelimit"), /r=29/); // r = remaining
});

// ---- trust proxy ------------------------------------------------------------------------
test("trust proxy is taken from TRUST_PROXY", () => {
  assert.equal(app.get("trust proxy"), 1);
});

test("TRUST_PROXY values are parsed safely", () => {
  const parse = (TRUST_PROXY) =>
    loadSecurityConfig({ TRUST_PROXY }).TRUST_PROXY;

  assert.equal(parse(undefined), false);
  assert.equal(parse("false"), false);
  assert.equal(parse("0"), 0);
  assert.equal(parse("2"), 2);
  assert.equal(parse("loopback, 10.0.0.0/8"), "loopback, 10.0.0.0/8");
  assert.throws(() => parse("true"), /lets clients fake their IP/);
});

// ---- Config checks ----------------------------------------------------------------------
test("CORS_ORIGINS must be full URLs and is required in production", () => {
  assert.throws(
    () => loadSecurityConfig({ CORS_ORIGINS: "app.example.com" }),
    /must be a full URL/,
  );
  assert.throws(
    () => loadSecurityConfig({ NODE_ENV: "production" }),
    /CORS_ORIGINS is required in production/,
  );
  assert.deepEqual(
    loadSecurityConfig({
      CORS_ORIGINS: " https://a.example/ ,https://b.example",
    }).CORS_ORIGINS,
    ["https://a.example", "https://b.example"],
  );
});

test("default limits match the ticket: login 5 per minute", () => {
  const defaults = loadSecurityConfig({});

  assert.equal(defaults.LOGIN_RATE_LIMIT_MAX, 5);
  assert.equal(defaults.LOGIN_RATE_LIMIT_WINDOW_MS, 60 * 1000);
  assert.equal(defaults.API_RATE_LIMIT_MAX, 300);
  assert.equal(defaults.API_RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000);
});
