// Malformed input is rejected at the edge, so services only get valid data.
//
// - validate() checks { body, params, query }
// - every :id style URL parameter must be a positive integer
// - unknown fields are stripped
// - services do not repeat the checks

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const { tokenFor, withSessionUsers } = require("./helpers/session");
const { z } = require("zod");

process.env.JWT_SECRET = "test-only-secret";

// ---- Fake Prisma: any database call fails, so nothing real is touched ----
const prismaPath = path.join(__dirname, "..", "src", "config", "prisma.js");
const failingModel = new Proxy(
  {},
  {
    get: () => async () => {
      throw new Error("fake database");
    },
  },
);
require.cache[prismaPath] = {
  id: prismaPath,
  filename: prismaPath,
  loaded: true,
  // Except the auth middleware's user lookup, answered by the session helper.
  exports: new Proxy(
    {},
    {
      get: (_target, name) =>
        name === "user" ? withSessionUsers(failingModel) : failingModel,
    },
  ),
};

const validate = require("../src/middleware/validator");
const { errorHandler } = require("../src/middleware/errorHandler");
const { idParams } = require("../src/validators/common");

// ---- Record where each router is mounted (Express 5 does not keep it) ----
const mounts = [];
const originalUse = express.application.use;
express.application.use = function (mountPath, ...handlers) {
  if (typeof mountPath === "string") {
    for (const h of handlers) {
      if (h && Array.isArray(h.stack)) mounts.push({ mountPath, router: h });
    }
  }
  return originalUse.call(this, mountPath, ...handlers);
};
const app = require("../src/app");
express.application.use = originalUse;

const routes = [];
for (const { mountPath, router } of mounts) {
  for (const layer of router.stack) {
    if (!layer.route) continue;
    for (const method of Object.keys(layer.route.methods)) {
      routes.push({
        method: method.toUpperCase(),
        path: mountPath + layer.route.path,
      });
    }
  }
}

// ---- A small app to test validate() on its own ----------------------------
const testApp = express();
testApp.use(express.json());
testApp.post(
  "/items/:id",
  validate({
    params: idParams(),
    query: z.object({ page: z.coerce.number().int().min(1).default(1) }),
    body: z.object({
      name: z.string().min(1),
      tags: z.array(z.object({ label: z.string() })).optional(),
    }),
  }),
  (req, res) => {
    res.json({
      data: { params: req.params, query: req.query, body: req.body },
    });
  },
);
testApp.use(errorHandler);

let appServer;
let testServer;
let appUrl;
let testUrl;
const originalConsoleError = console.error;

const listen = async (expressApp) => {
  const server = expressApp.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
};

before(async () => {
  console.error = () => {};
  ({ server: appServer, url: appUrl } = await listen(app));
  ({ server: testServer, url: testUrl } = await listen(testApp));
});

after(() => {
  appServer.close();
  testServer.close();
  console.error = originalConsoleError;
});

const send = async (url, method, body) => {
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

// ---- validate() supports { body, params, query } ---------------------------
test("validate() parses params, query and body and passes the clean values on", async () => {
  const res = await send(`${testUrl}/items/42?page=3`, "POST", {
    name: "Soap",
  });

  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, {
    params: { id: 42 }, // a number, not "42"
    query: { page: 3 }, // a number, not "3"
    body: { name: "Soap" },
  });
});

test("validate() applies query defaults", async () => {
  const res = await send(`${testUrl}/items/1`, "POST", { name: "Soap" });

  assert.deepEqual(res.body.data.query, { page: 1 });
});

test("validate() reports problems in every location at once, with where they are", async () => {
  const res = await send(`${testUrl}/items/abc?page=0`, "POST", { name: "" });

  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, "VALIDATION_ERROR");
  const where = res.body.error.details
    .map((d) => `${d.location}.${d.field}`)
    .sort();
  assert.deepEqual(where, ["body.name", "params.id", "query.page"]);
});

test("validate() rejects a body that is not an object", async () => {
  const res = await send(`${testUrl}/items/1`, "POST", ["not", "an", "object"]);

  assert.equal(res.status, 400);
  assert.deepEqual(
    res.body.error.details.map((d) => d.field),
    ["body"],
  );
});

test("validate() refuses to be wired up wrongly", () => {
  assert.throws(
    () => validate(z.object({})),
    /expects \{ body, params, query \}/,
  );
  assert.throws(() => validate({ bdy: z.object({}) }), /unknown location/);
  assert.throws(() => validate(), /expects/);
});

// ---- Unknown fields are stripped -------------------------------------------
test("unknown fields are stripped from body, nested objects and query", async () => {
  const res = await send(`${testUrl}/items/7?page=2&debug=1`, "POST", {
    name: "Soap",
    isAdmin: true,
    tags: [{ label: "new", color: "red" }],
  });

  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data.body, {
    name: "Soap",
    tags: [{ label: "new" }],
  });
  assert.deepEqual(res.body.data.query, { page: 2 });
});

test("the real schemas strip fields clients must not set", () => {
  const { createUserSchema } = require("../src/validators/uservalidator");
  const { createProductSchema } = require("../src/validators/productvalidator");
  const { createSaleSchema } = require("../src/validators/salevalidator");

  // An admin creating a user cannot set the password, role_id or isActive.
  const user = createUserSchema.parse({
    name: "Ama",
    email: "AMA@Example.com",
    role: "STAFF",
    password: "chosen-by-the-admin",
    role_id: 1,
    isActive: false,
    mustChangePassword: false,
  });
  assert.deepEqual(Object.keys(user).sort(), ["email", "name", "role"]);
  assert.equal(user.email, "ama@example.com");

  const product = createProductSchema.parse({
    name: "Soap",
    sku: "S-1",
    cost_price: "1",
    selling_price: "2",
    category_id: "3",
    isActive: false,
    id: 99,
  });
  assert.equal(product.isActive, undefined);
  assert.equal(product.id, undefined);
  assert.equal(product.category_id, 3);

  const sale = createSaleSchema.parse({
    userId: 1,
    items: [{ productId: "1", quantity: "2" }],
  });
  assert.deepEqual(sale, { items: [{ productId: 1, quantity: 2 }] });
});

// ---- :id params must be positive integers ----------------------------------
test("idParams accepts only plain positive integers", () => {
  const schema = idParams();

  for (const good of ["1", "42", "2147483647"]) {
    assert.ok(schema.safeParse({ id: good }).success, good);
  }
  for (const bad of [
    "0",
    "-1",
    "1.5",
    "abc",
    "05",
    "1e3",
    "0x10",
    " 7",
    "",
    "2147483648",
  ]) {
    assert.equal(
      schema.safeParse({ id: bad }).success,
      false,
      JSON.stringify(bad),
    );
  }
});

test("every route with a URL parameter rejects a bad value with 400", async () => {
  const withParams = routes.filter((r) => r.path.includes("/:"));
  assert.ok(withParams.length >= 15, `found only ${withParams.length}`);

  const token = tokenFor("ADMIN");
  const notChecked = [];

  for (const r of withParams) {
    for (const bad of ["abc", "0", "1.5", "99999999999"]) {
      const res = await fetch(appUrl + r.path.replace(/:\w+/g, bad), {
        method: r.method,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: r.method === "GET" ? undefined : "{}",
      });
      const body = await res.json();
      // Must be stopped by validation, never reach the (failing) database.
      const paramError =
        res.status === 400 &&
        body.error.details?.some((d) => d.location === "params");
      if (!paramError)
        notChecked.push(`${r.method} ${r.path} with ${bad} -> ${res.status}`);
    }
  }

  assert.deepEqual(notChecked, []);
});

// ---- Every route with a body is validated ----------------------------------
test("every POST/PUT/PATCH route with a body rejects an invalid one with 400", async () => {
  // Routes that take no body at all.
  const NO_BODY = new Set([
    "PATCH /api/products/:id/restore",
    "PATCH /api/users/:id/deactivate",
    "PATCH /api/users/:id/activate",
    "POST /api/users/:id/reset-password",
    // The audit log is read-only: these always answer 405 and read no body
    // (test/auditLogs.test.js checks the 405s).
    "POST /api/audit-logs/",
    "PUT /api/audit-logs/",
    "PATCH /api/audit-logs/",
    "PUT /api/audit-logs/:id",
    "PATCH /api/audit-logs/:id",
  ]);
  const token = tokenFor("ADMIN");
  const notChecked = [];

  for (const r of routes) {
    if (!["POST", "PUT", "PATCH"].includes(r.method)) continue;
    if (NO_BODY.has(`${r.method} ${r.path}`)) continue;

    const res = await fetch(appUrl + r.path.replace(/:\w+/g, "1"), {
      method: r.method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(["not", "an", "object"]), // valid JSON, wrong shape
    });
    const body = await res.json();
    const bodyError =
      res.status === 400 &&
      body.error.details?.some((d) => d.location === "body");
    if (!bodyError) notChecked.push(`${r.method} ${r.path} -> ${res.status}`);
  }

  assert.deepEqual(notChecked, []);
});

// ---- Schemas exist for every resource --------------------------------------
test("schemas exist for auth, products, categories, suppliers, purchases, sales, expenses, inventory and users", () => {
  const expected = {
    authvalidator: ["authRequests"],
    productvalidator: ["productRequests"],
    categoryvalidator: ["categoryRequests"],
    suppliervalidator: ["supplierRequests"],
    purchasevalidator: ["purchaseRequests"],
    salevalidator: ["saleRequests"],
    expensevalidator: ["expenseRequests"],
    inventoryvalidator: ["inventoryRequests"],
    uservalidator: ["userRequests"],
  };

  for (const [file, exportsNeeded] of Object.entries(expected)) {
    const mod = require(`../src/validators/${file}`);
    for (const name of exportsNeeded) {
      assert.ok(mod[name], `${file} exports ${name}`);
      // Each entry must be usable with validate()
      for (const [key, schemas] of Object.entries(mod[name])) {
        assert.doesNotThrow(() => validate(schemas), `${file}.${name}.${key}`);
      }
    }
  }
});

// ---- Services do not repeat the input checks --------------------------------
test("services do not throw ValidationError (input is checked at the edge)", () => {
  const dir = path.join(__dirname, "..", "src", "services");
  for (const file of fs.readdirSync(dir)) {
    const source = fs.readFileSync(path.join(dir, file), "utf8");
    assert.doesNotMatch(
      source,
      /ValidationError/,
      `${file} still validates input`,
    );
  }
});
