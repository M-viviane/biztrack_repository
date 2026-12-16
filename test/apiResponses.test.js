// Every endpoint answers in one predictable shape:
//   success -> { data }
//   failure -> { error: { code, message, details } }
// and each kind of failure gets the right status code.
//
// Goes through the real Express app over HTTP, with a fake Prisma client.

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { tokenFor, withSessionUsers } = require("./helpers/session");

process.env.JWT_SECRET = "test-only-secret";

// ---- Fake Prisma ---------------------------------------------------------
// Default answers for any model; tests override single methods in `overrides`.
let overrides;

const defaultAnswer = (method) => {
  switch (method) {
    case "findMany":
      return [];
    case "count":
      return 0;
    case "aggregate":
      return { _sum: {} };
    case "findUnique":
    case "findFirst":
      return { id: 1 };
    default:
      return { id: 1 };
  }
};

const model = (name) =>
  new Proxy(
    {},
    {
      get: (_target, method) => async (args) => {
        const key = `${name}.${String(method)}`;
        if (overrides[key]) return overrides[key](args);
        return defaultAnswer(String(method));
      },
    },
  );

const fakePrisma = new Proxy(
  {},
  {
    get: (_target, name) => {
      if (name === "$transaction") return async (fn) => fn(fakePrisma);
      // Like the real client: models are lowerCamelCase (prisma.inventory),
      // so prisma.Inventory does not exist.
      if (typeof name !== "string" || /^[A-Z]/.test(name)) return undefined;
      // The auth middleware's user lookup is answered by the session helper.
      if (name === "user") return withSessionUsers(model(name));
      return model(name);
    },
  },
);

const prismaPath = path.join(__dirname, "..", "src", "config", "prisma.js");
require.cache[prismaPath] = {
  id: prismaPath,
  filename: prismaPath,
  loaded: true,
  exports: fakePrisma,
};

const app = require("../src/app");

let server;
let baseUrl;
const originalConsoleError = console.error;

before(async () => {
  console.error = () => {};
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  console.error = originalConsoleError;
});

beforeEach(() => {
  overrides = {};
});

const token = (role) => tokenFor(role);

const request = async (method, url, { role = "ADMIN", body } = {}) => {
  const headers = { "Content-Type": "application/json" };
  if (role) headers.Authorization = `Bearer ${token(role)}`;
  const res = await fetch(baseUrl + url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

const assertError = (res, status, code) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  assert.deepEqual(Object.keys(res.body), ["error"]);
  assert.equal(res.body.error.code, code);
  assert.equal(typeof res.body.error.message, "string");
  assert.ok("details" in res.body.error);
};

// ---- No try/catch left in any controller ---------------------------------
test("no controller has try/catch or console.log", () => {
  const dir = path.join(__dirname, "..", "src", "controllers");
  for (const file of fs.readdirSync(dir)) {
    const source = fs.readFileSync(path.join(dir, file), "utf8");
    assert.doesNotMatch(source, /\btry\s*\{/, `${file} still has try/catch`);
    assert.doesNotMatch(source, /console\.log/, `${file} has console.log`);
  }
});

// ---- Success shape on every read endpoint --------------------------------
const GET_ROUTES = [
  "/api/healthroutes",
  "/api/auth/profile",
  "/api/products",
  "/api/inventory",
  "/api/inventory/product/1",
  "/api/inventory/movements",
  "/api/inventory/movements/product/1",
  "/api/suppliers",
  "/api/suppliers/1",
  "/api/category",
  "/api/purchase",
  "/api/purchase/1",
  "/api/sales",
  "/api/sales/1",
  "/api/expenses",
  "/api/expenses/1",
  "/api/reports/sales-summary",
  "/api/reports/expense-summary",
  "/api/reports/revenue",
  "/api/reports/profit",
  "/api/dashboard",
  "/api/users",
  "/api/users/1",
];

// Paginated lists answer { data: [...one page], meta: { page, limit, total } }.
const LIST_ROUTES = new Set([
  "/api/products",
  "/api/inventory",
  "/api/inventory/movements",
  "/api/inventory/movements/product/1",
  "/api/suppliers",
  "/api/category",
  "/api/purchase",
  "/api/sales",
  "/api/expenses",
  "/api/users",
]);

test("every GET endpoint answers 200 with { data }, lists with { data, meta }", async () => {
  overrides["product.findUnique"] = async () => ({ id: 1, isActive: true });

  for (const url of GET_ROUTES) {
    const res = await request("GET", url);
    assert.equal(res.status, 200, `${url} -> ${JSON.stringify(res.body)}`);
    if (LIST_ROUTES.has(url)) {
      assert.deepEqual(Object.keys(res.body), ["data", "meta"], url);
      assert.ok(Array.isArray(res.body.data), `${url}: data is the page`);
      // No query: page 1, 20 rows (the fake has none).
      assert.deepEqual(res.body.meta, { page: 1, limit: 20, total: 0 }, url);
    } else {
      assert.deepEqual(Object.keys(res.body), ["data"], url);
    }
  }
});

// ---- 400: invalid ids and bodies -----------------------------------------
test("a non-numeric id is a 400 VALIDATION_ERROR on every :id route", async () => {
  for (const url of [
    "/api/products/abc",
    "/api/suppliers/abc",
    "/api/purchase/abc",
    "/api/sales/abc",
    "/api/expenses/abc",
    "/api/users/abc",
    "/api/inventory/product/abc",
    "/api/inventory/movements/product/abc",
  ]) {
    assertError(await request("GET", url), 400, "VALIDATION_ERROR");
  }
});

test("invalid request bodies are a 400 VALIDATION_ERROR with field details", async () => {
  const cases = [
    [
      "POST",
      "/api/users",
      { email: "not-an-email", role: "OWNER" },
      ["name", "email", "role"],
    ],
    ["PATCH", "/api/users/2/role", { role: "admin" }, ["role"]],
    [
      "POST",
      "/api/auth/change-password",
      { currentPassword: "same-password", newPassword: "same-password" },
      ["newPassword"],
    ],
    ["POST", "/api/auth/login", {}, ["email", "password"]],
    ["POST", "/api/suppliers", { name: "" }, ["name"]],
    [
      "POST",
      "/api/expenses",
      { title: "Rent", category: "FOOD", amount: -5 },
      ["category", "amount"],
    ],
    ["PUT", "/api/expenses/1", { amount: 0 }, ["amount"]],
    [
      "POST",
      "/api/inventory/stock-in",
      { productId: 1, quantity: 0 },
      ["quantity"],
    ],
    ["POST", "/api/inventory/stock-out", { quantity: 2 }, ["productId"]],
    ["POST", "/api/sales", { items: [] }, ["items"]],
    [
      "POST",
      "/api/purchase",
      {
        supplierId: 1,
        userId: 1,
        items: [{ productId: 1, quantity: 1, unitCost: -1 }],
      },
      ["items.0.unitCost"],
    ],
    ["PUT", "/api/purchase/1", { userId: 2 }, ["supplierId"]],
  ];

  for (const [method, url, body, fields] of cases) {
    const res = await request(method, url, {
      body,
      role: url === "/api/auth/login" ? null : "ADMIN",
    });
    assertError(res, 400, "VALIDATION_ERROR");
    const got = res.body.error.details.map((d) => d.field);
    for (const field of fields) {
      assert.ok(
        got.includes(field),
        `${method} ${url}: expected ${field} in ${got}`,
      );
    }
  }
});

// ---- 401 / 409: auth service ---------------------------------------------
test("login with a wrong email is 401 UNAUTHORIZED", async () => {
  overrides["user.findUnique"] = async () => null;

  const res = await request("POST", "/api/auth/login", {
    role: null,
    body: { email: "nobody@example.com", password: "whatever" },
  });

  assertError(res, 401, "UNAUTHORIZED");
  assert.equal(res.body.error.message, "Invalid email or password");
});

test("creating a user with an email that exists (Prisma P2002) is 409 CONFLICT", async () => {
  overrides["role.findUnique"] = async () => ({ id: 3, name: "STAFF" });
  overrides["user.create"] = async () => {
    const error = new Error(
      "Unique constraint failed on the fields: (`email`)",
    );
    error.code = "P2002";
    error.meta = { target: ["email"] };
    throw error;
  };

  const res = await request("POST", "/api/users", {
    body: { name: "Ama", email: "ama@example.com", role: "STAFF" },
  });

  assertError(res, 409, "CONFLICT");
  assert.deepEqual(res.body.error.details, { fields: ["email"] });
});

// ---- 404: missing records ------------------------------------------------
test("missing records are 404 NOT_FOUND", async () => {
  for (const model of [
    "supplier",
    "purchase",
    "sale",
    "expense",
    "inventory",
    "user",
    "product",
  ]) {
    overrides[`${model}.findUnique`] = async () => null;
  }

  for (const url of [
    "/api/suppliers/9",
    "/api/purchase/9",
    "/api/sales/9",
    "/api/expenses/9",
    "/api/inventory/product/9",
    // Missing product (or another business's): 404, not an empty list.
    "/api/inventory/movements/product/9",
    "/api/users/9",
  ]) {
    assertError(await request("GET", url), 404, "NOT_FOUND");
  }
});

test("selling a product that does not exist is 404 NOT_FOUND", async () => {
  // The sale loads its products in one findMany; product 9 is not among them.
  overrides["product.findMany"] = async () => [];

  const res = await request("POST", "/api/sales", {
    role: "STAFF",
    body: { items: [{ productId: 9, quantity: 1 }] },
  });

  assertError(res, 404, "NOT_FOUND");
  assert.equal(res.body.error.message, "Product 9 not found");
});

// ---- 409: business rules -------------------------------------------------
test("selling more than the stock is 409 CONFLICT", async () => {
  // The sale loads its products in one findMany.
  overrides["product.findMany"] = async () => [
    { id: 1, isActive: true, selling_price: 500 },
  ];
  overrides["inventory.findUnique"] = async () => ({
    productId: 1,
    quantity: 2,
  });
  // The atomic "quantity >= 5" update changes no row.
  overrides["inventory.updateMany"] = async () => ({ count: 0 });

  const res = await request("POST", "/api/sales", {
    role: "STAFF",
    body: { items: [{ productId: 1, quantity: 5 }] },
  });

  assertError(res, 409, "CONFLICT");
  assert.match(res.body.error.message, /Insufficient stock/);
});

test("stock-in for a retired product is 409 CONFLICT", async () => {
  overrides["product.findUnique"] = async () => ({ id: 1, isActive: false });

  const res = await request("POST", "/api/inventory/stock-in", {
    body: { productId: 1, quantity: 5 },
  });

  assertError(res, 409, "CONFLICT");
});

// ---- Purchases work end to end --------------------------------------------
test("creating a purchase succeeds (stock is increased through tx.inventory)", async () => {
  overrides["product.findUnique"] = async () => ({ id: 1, isActive: true });
  overrides["purchase.create"] = async ({ data }) => ({ id: 7, ...data });
  let stockIncreased = false;
  overrides["inventory.upsert"] = async () => {
    stockIncreased = true;
    return { productId: 1, quantity: 5 };
  };

  const res = await request("POST", "/api/purchase", {
    body: {
      supplierId: 1,
      userId: 1,
      items: [{ productId: 1, quantity: 5, unitCost: 100 }],
    },
  });

  assert.equal(res.status, 201, JSON.stringify(res.body));
  // Money is sent as a string with exactly 2 decimals.
  assert.equal(res.body.data.total_amount, "500.00");
  assert.ok(stockIncreased);
});

// ---- 500 stays generic ----------------------------------------------------
test("a crash in any service is a generic 500 in production", async () => {
  const originalNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  overrides["sale.findMany"] = async () => {
    throw new Error('relation "sales" does not exist');
  };

  try {
    const res = await request("GET", "/api/sales");

    assert.equal(res.status, 500);
    assert.deepEqual(res.body, {
      error: {
        code: "INTERNAL_ERROR",
        message: "Something went wrong",
        details: null,
      },
    });
  } finally {
    process.env.NODE_ENV = originalNodeEnv;
  }
});
