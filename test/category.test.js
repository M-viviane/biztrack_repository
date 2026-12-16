// Category endpoints: create, read, update and retire (soft delete),
// with Zod validation, role checks, and no race between check and write.
// Goes through the real Express app over HTTP, with a fake Prisma client.

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { tokenFor, withSessionUsers } = require("./helpers/session");

process.env.JWT_SECRET = "test-only-secret";

// ---- Fake Prisma ----------------------------------------------------------
let categories;
let products;
let writes;
let lastInclude;

// Like Prisma's where: plain values, { equals, mode: "insensitive" }, NOT.
const matchValue = (actual, expected) => {
  if (expected && typeof expected === "object" && "equals" in expected) {
    return expected.mode === "insensitive"
      ? String(actual).toLowerCase() === String(expected.equals).toLowerCase()
      : actual === expected.equals;
  }
  return actual === expected;
};

const matches = (row, where = {}) =>
  Object.entries(where).every(([key, value]) =>
    key === "NOT" ? !matches(row, value) : matchValue(row[key], value),
  );

// Like Prisma's include: { product: { where: {...} } }
const withProducts = (category, include) => {
  lastInclude = include;
  const filter = include?.product?.where;
  return {
    ...category,
    product: products.filter(
      (p) => p.category_id === category.id && matches(p, filter),
    ),
  };
};

const fakePrisma = {
  // Lists read the count and the page in one transaction.
  $transaction: async (fn) => fn(fakePrisma),
  user: withSessionUsers(), // the logged-in user, for the auth middleware
  category: {
    create: async ({ data }) => {
      const row = { id: categories.length + 1, ...data };
      categories.push(row);
      writes.push({ method: "create", data });
      return row;
    },
    findMany: async ({ where, include }) =>
      categories
        .filter((c) => matches(c, where))
        .map((c) => withProducts(c, include)),
    // Lists are paginated: total = every matching category.
    count: async ({ where }) => categories.filter((c) => matches(c, where)).length,
    findFirst: async ({ where, include }) => {
      const row = categories.find((c) => matches(c, where));
      return row ? withProducts(row, include) : null;
    },
    // Like real Prisma: every condition in `where` must match, else P2025.
    update: async ({ where, data }) => {
      const row = categories.find((c) => matches(c, where));
      if (!row) {
        const error = new Error("No record was found for an update.");
        error.code = "P2025";
        throw error;
      }
      writes.push({ method: "update", where, data });
      Object.assign(row, data);
      return row;
    },
  },
};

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

before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

beforeEach(() => {
  categories = [
    { id: 1, name: "Soaps", description: "Bath", isActive: true },
    { id: 2, name: "Old stuff", description: null, isActive: false },
  ];
  products = [
    { id: 10, name: "Lavender soap", category_id: 1, isActive: true },
    { id: 11, name: "Retired soap", category_id: 1, isActive: false },
  ];
  writes = [];
  lastInclude = undefined;
});

const request = async (method, url, { role = "ADMIN", body } = {}) => {
  const headers = { "Content-Type": "application/json" };
  if (role) headers.Authorization = `Bearer ${tokenFor(role)}`;
  const res = await fetch(baseUrl + url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

// ---- Create -----------------------------------------------------------------
test("POST creates an active category and strips unknown fields", async () => {
  const res = await request("POST", "/api/category", {
    role: "MANAGER",
    body: { name: "  Drinks  ", description: "Cold", isActive: false, id: 99 },
  });

  assert.equal(res.status, 201);
  assert.equal(res.body.data.name, "Drinks"); // trimmed
  assert.equal(res.body.data.isActive, true); // isActive from the body ignored
  assert.equal(res.body.data.id, 3); // id from the body ignored
});

// ---- Unique names -------------------------------------------------------------
test("POST with a name already used (any case) is a 409 and writes nothing", async () => {
  const res = await request("POST", "/api/category", {
    body: { name: " SOAPS " },
  });

  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, "CONFLICT");
  assert.equal(
    res.body.error.message,
    'A category named "Soaps" already exists',
  );
  assert.equal(writes.length, 0);
});

test("POST with the name of a retired category is a 409 that says so", async () => {
  const res = await request("POST", "/api/category", {
    body: { name: "old stuff" },
  });

  assert.equal(res.status, 409);
  assert.equal(
    res.body.error.message,
    'A retired category is named "Old stuff". Choose another name.',
  );
  assert.equal(writes.length, 0);
});

test("PUT may keep its own name (even in another case)", async () => {
  const res = await request("PUT", "/api/category/1", {
    body: { name: "SOAPS" },
  });

  assert.equal(res.status, 200);
  assert.equal(categories[0].name, "SOAPS");
});

test("PUT to another category's name is a 409 and changes nothing", async () => {
  const res = await request("PUT", "/api/category/1", {
    body: { name: "Old Stuff" },
  });

  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, "CONFLICT");
  assert.equal(categories[0].name, "Soaps");
  assert.equal(writes.length, 0);
});

test("a duplicate that races past the check is still a 409 (unique index, P2002)", async () => {
  const create = fakePrisma.category.create;
  fakePrisma.category.create = async () => {
    const error = new Error("Unique constraint failed");
    error.code = "P2002";
    throw error;
  };
  try {
    const res = await request("POST", "/api/category", {
      body: { name: "Drinks" },
    });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, "CONFLICT");
  } finally {
    fakePrisma.category.create = create;
  }
});

test("POST without a name is a 400 VALIDATION_ERROR and writes nothing", async () => {
  const res = await request("POST", "/api/category", { body: { name: "   " } });

  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, "VALIDATION_ERROR");
  assert.equal(res.body.error.details[0].field, "name");
  assert.equal(writes.length, 0);
});

// ---- Read -------------------------------------------------------------------
test("GET / lists active categories with only their active products", async () => {
  const res = await request("GET", "/api/category");

  assert.equal(res.status, 200);
  assert.deepEqual(
    res.body.data.map((c) => c.id),
    [1],
  );
  assert.deepEqual(
    res.body.data[0].product.map((p) => p.id),
    [10],
  );
  assert.deepEqual(lastInclude.product.where, { isActive: true });
});

test("GET /:id returns an active category with only its active products", async () => {
  const res = await request("GET", "/api/category/1");

  assert.equal(res.status, 200);
  assert.equal(res.body.data.name, "Soaps");
  assert.deepEqual(
    res.body.data.product.map((p) => p.id),
    [10],
  );
});

test("GET /:id is 404 for a retired or unknown category", async () => {
  for (const id of [2, 999]) {
    const res = await request("GET", `/api/category/${id}`);
    assert.equal(res.status, 404, `id ${id}`);
    assert.equal(res.body.error.message, "Category not found");
  }
});

test("GET /:id with a bad id is a 400", async () => {
  const res = await request("GET", "/api/category/abc");

  assert.equal(res.status, 400);
  assert.equal(res.body.error.details[0].location, "params");
});

// ---- Update -----------------------------------------------------------------
test("PUT changes only the fields sent, with ONE conditional write", async () => {
  const res = await request("PUT", "/api/category/1", {
    role: "MANAGER",
    body: { name: "Soaps & gels", isActive: false },
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.data.name, "Soaps & gels");
  assert.equal(res.body.data.description, "Bath"); // not sent, kept
  assert.equal(res.body.data.isActive, true); // isActive stripped
  assert.deepEqual(writes, [
    {
      method: "update",
      where: { id: 1, isActive: true },
      data: { name: "Soaps & gels" },
    },
  ]);
});

test("PUT on a retired category is 404 and changes nothing", async () => {
  const res = await request("PUT", "/api/category/2", {
    body: { name: "Back?" },
  });

  assert.equal(res.status, 404);
  assert.equal(writes.length, 0);
  assert.equal(categories[1].name, "Old stuff");
});

test("PUT with an empty name is a 400", async () => {
  const res = await request("PUT", "/api/category/1", { body: { name: "" } });

  assert.equal(res.status, 400);
  assert.equal(writes.length, 0);
});

// ---- Delete (retire) --------------------------------------------------------
test("DELETE retires the category with one write and keeps the row", async () => {
  const res = await request("DELETE", "/api/category/1");

  assert.equal(res.status, 200);
  assert.equal(res.body.data.isActive, false);
  assert.deepEqual(writes, [
    {
      method: "update",
      where: { id: 1, isActive: true },
      data: { isActive: false },
    },
  ]);
  assert.equal(categories.length, 2); // row kept, so products still point to it
});

test("DELETE twice: the second is a 404 (already retired)", async () => {
  await request("DELETE", "/api/category/1");
  const res = await request("DELETE", "/api/category/1");

  assert.equal(res.status, 404);
  assert.equal(writes.length, 1);
});

// ---- Roles --------------------------------------------------------------------
test("STAFF cannot use any category endpoint (403)", async () => {
  for (const [method, url, body] of [
    ["GET", "/api/category"],
    ["GET", "/api/category/1"],
    ["POST", "/api/category", { name: "x" }],
    ["PUT", "/api/category/1", { name: "x" }],
    ["DELETE", "/api/category/1"],
  ]) {
    const res = await request(method, url, { role: "STAFF", body });
    assert.equal(res.status, 403, `${method} ${url}`);
  }
  assert.equal(writes.length, 0);
});

test("MANAGER cannot delete a category (403); only ADMIN can", async () => {
  const res = await request("DELETE", "/api/category/1", { role: "MANAGER" });

  assert.equal(res.status, 403);
  assert.equal(categories[0].isActive, true);
});

test("login and role are checked before the input (401 beats 400)", async () => {
  const res = await request("POST", "/api/category", { role: null, body: {} });

  assert.equal(res.status, 401);
});
