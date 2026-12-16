// BT: one predictable error shape with the right status code.
//
//   success -> { data }
//   failure -> { error: { code, message, details } }
//
// Goes through the real Express app over HTTP, with a fake Prisma client.

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { tokenFor, withSessionUsers } = require("./helpers/session");

process.env.JWT_SECRET = "test-only-secret";

// ---- Fake Prisma: each test decides what product.create does ------------
let createImpl;
// Categories the product may point to: 1 is active, 2 is retired.
const fakeCategories = [
  { id: 1, name: "Soaps", isActive: true },
  { id: 2, name: "Old", isActive: false },
];
const prismaPath = path.join(__dirname, "..", "src", "config", "prisma.js");
require.cache[prismaPath] = {
  id: prismaPath,
  filename: prismaPath,
  loaded: true,
  exports: {
    user: withSessionUsers(), // the logged-in user, for the auth middleware
    product: {
      create: (args) => createImpl(args),
      findMany: async () => [{ id: 1, name: "Soap", isActive: true }],
      count: async () => 1,
      findUnique: async () => null,
    },
    category: {
      findUnique: async ({ where }) =>
        fakeCategories.find((c) => c.id === where.id) || null,
    },
    // Product changes are saved with their audit row in one transaction.
    auditLog: { create: async ({ data }) => data },
    $transaction(fn) {
      return fn(this);
    },
  },
};

const {
  AppError,
  ValidationError,
  UnauthorizedError,
  ForbiddenError,
  NotFoundError,
  ConflictError,
} = require("../src/utils/AppError");
const app = require("../src/app");

const validProduct = {
  name: "Soap",
  sku: "SOAP-1",
  cost_price: 300,
  selling_price: 500,
  category_id: 1,
};

const prismaError = (code, meta) => {
  const error = new Error(`Prisma internal message for ${code}`);
  error.code = code;
  error.meta = meta;
  return error;
};

let server;
let baseUrl;
const originalNodeEnv = process.env.NODE_ENV;
const originalConsoleError = console.error;

before(async () => {
  console.error = () => {}; // the handler logs unknown errors
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  console.error = originalConsoleError;
});

beforeEach(() => {
  process.env.NODE_ENV = originalNodeEnv;
  createImpl = async ({ data }) => ({ id: 1, ...data });
});

const token = (role) => tokenFor(role);

const request = async (method, url, { role, body, rawBody } = {}) => {
  const headers = { "Content-Type": "application/json" };
  if (role) headers.Authorization = `Bearer ${token(role)}`;
  const res = await fetch(baseUrl + url, {
    method,
    headers,
    body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  return { status: res.status, body: await res.json() };
};

const createProduct = () =>
  request("POST", "/api/products", { role: "ADMIN", body: validProduct });

// Every failure must have exactly this shape.
const assertErrorShape = (body, code) => {
  assert.deepEqual(Object.keys(body), ["error"]);
  assert.equal(body.error.code, code);
  assert.equal(typeof body.error.message, "string");
  assert.ok("details" in body.error);
};

// ---- AppError subclasses -------------------------------------------------
test("AppError subclasses carry the right status and code", () => {
  const cases = [
    [new ValidationError(), 400, "VALIDATION_ERROR"],
    [new UnauthorizedError(), 401, "UNAUTHORIZED"],
    [new ForbiddenError(), 403, "FORBIDDEN"],
    [new NotFoundError(), 404, "NOT_FOUND"],
    [new ConflictError(), 409, "CONFLICT"],
  ];

  for (const [error, status, code] of cases) {
    assert.ok(error instanceof AppError);
    assert.ok(error instanceof Error);
    assert.equal(error.statusCode, status);
    assert.equal(error.code, code);
  }
});

// ---- Success shape -------------------------------------------------------
test("success responses are wrapped in { data } (lists add meta)", async () => {
  const res = await request("GET", "/api/products", { role: "STAFF" });

  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.body), ["data", "meta"]);
  assert.equal(res.body.data[0].name, "Soap");
  assert.deepEqual(res.body.meta, { page: 1, limit: 20, total: 1 });
});

test("POST /api/products returns 201 with { data }", async () => {
  const res = await createProduct();

  assert.equal(res.status, 201);
  assert.equal(res.body.data.sku, "SOAP-1");
});

// ---- Prisma mapping ------------------------------------------------------
test("Prisma P2002 (duplicate) becomes 409 CONFLICT", async () => {
  createImpl = async () => {
    throw prismaError("P2002", { target: ["sku"] });
  };

  const res = await createProduct();

  assert.equal(res.status, 409);
  assertErrorShape(res.body, "CONFLICT");
  assert.deepEqual(res.body.error.details, { fields: ["sku"] });
  assert.doesNotMatch(res.body.error.message, /Prisma/);
});

test("Prisma P2025 (record not found) becomes 404 NOT_FOUND", async () => {
  createImpl = async () => {
    throw prismaError("P2025");
  };

  const res = await createProduct();

  assert.equal(res.status, 404);
  assertErrorShape(res.body, "NOT_FOUND");
  assert.doesNotMatch(res.body.error.message, /Prisma/);
});

test("Prisma P2003 (foreign key) becomes 400 BAD_REQUEST without internals", async () => {
  createImpl = async () => {
    throw prismaError("P2003", {
      field_name: "product_category_id_fkey (index)",
    });
  };

  const res = await createProduct();

  assert.equal(res.status, 400);
  assert.deepEqual(res.body, {
    error: {
      code: "BAD_REQUEST",
      message: "Referenced record does not exist.",
      details: null,
    },
  });
  const text = JSON.stringify(res.body);
  assert.doesNotMatch(text, /Prisma|fkey|P2003/);
});

test("P2003 is hidden the same way in production", async () => {
  process.env.NODE_ENV = "production";
  createImpl = async () => {
    throw prismaError("P2003");
  };

  const res = await createProduct();

  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, "BAD_REQUEST");
  assert.equal(res.body.error.stack, undefined);
});

// ---- Unknown errors ------------------------------------------------------
test("an unknown error becomes 500 with a generic message", async () => {
  createImpl = async () => {
    throw new Error("connection to db-host:5432 refused");
  };

  const res = await createProduct();

  assert.equal(res.status, 500);
  assertErrorShape(res.body, "INTERNAL_ERROR");
  assert.equal(res.body.error.message, "Something went wrong");
});

test("in production, no stack trace or internal message is sent", async () => {
  process.env.NODE_ENV = "production";
  createImpl = async () => {
    throw new Error("connection to db-host:5432 refused");
  };

  const res = await createProduct();
  const text = JSON.stringify(res.body);

  assert.equal(res.status, 500);
  assert.deepEqual(res.body, {
    error: {
      code: "INTERNAL_ERROR",
      message: "Something went wrong",
      details: null,
    },
  });
  assert.doesNotMatch(text, /db-host/);
  assert.doesNotMatch(text, /at .*\.js/);
});

test("outside production, the stack is included to help debugging", async () => {
  process.env.NODE_ENV = "development";
  createImpl = async () => {
    throw new Error("boom");
  };

  const res = await createProduct();

  assert.equal(res.status, 500);
  assert.equal(res.body.error.details.message, "boom");
  assert.match(res.body.error.stack, /boom/);
});

// ---- Validation, auth, routing -----------------------------------------
test("invalid body returns 400 VALIDATION_ERROR with field details", async () => {
  const res = await request("POST", "/api/products", {
    role: "ADMIN",
    body: { ...validProduct, name: "", selling_price: -1 },
  });

  assert.equal(res.status, 400);
  assertErrorShape(res.body, "VALIDATION_ERROR");
  const fields = res.body.error.details.map((d) => d.field);
  assert.ok(fields.includes("name"));
  assert.ok(fields.includes("selling_price"));
});

test("malformed JSON returns 400 VALIDATION_ERROR", async () => {
  const res = await request("POST", "/api/products", {
    role: "ADMIN",
    rawBody: "{not json",
  });

  assert.equal(res.status, 400);
  assertErrorShape(res.body, "VALIDATION_ERROR");
});

test("invalid id returns 400 VALIDATION_ERROR", async () => {
  const res = await request("GET", "/api/products/abc", { role: "ADMIN" });

  assert.equal(res.status, 400);
  assertErrorShape(res.body, "VALIDATION_ERROR");
});

test("missing product returns 404 NOT_FOUND", async () => {
  const res = await request("GET", "/api/products/999", { role: "ADMIN" });

  assert.equal(res.status, 404);
  assertErrorShape(res.body, "NOT_FOUND");
});

test("no token returns 401 UNAUTHORIZED", async () => {
  const res = await request("GET", "/api/products");

  assert.equal(res.status, 401);
  assertErrorShape(res.body, "UNAUTHORIZED");
});

test("wrong role returns 403 FORBIDDEN", async () => {
  const res = await request("POST", "/api/products", {
    role: "STAFF",
    body: validProduct,
  });

  assert.equal(res.status, 403);
  assertErrorShape(res.body, "FORBIDDEN");
});

test("unknown route returns 404 NOT_FOUND", async () => {
  const res = await request("GET", "/api/does-not-exist");

  assert.equal(res.status, 404);
  assertErrorShape(res.body, "NOT_FOUND");
});

// ---- No per-controller try/catch ---------------------------------------
test("productController has no try/catch (Express 5 forwards errors)", () => {
  const fs = require("node:fs");
  const source = fs.readFileSync(
    path.join(__dirname, "..", "src", "controllers", "productController.js"),
    "utf8",
  );

  assert.doesNotMatch(source, /\btry\s*\{/);
  assert.doesNotMatch(source, /console\.log/);
});
