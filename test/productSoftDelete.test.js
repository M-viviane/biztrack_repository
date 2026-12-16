// BT-003: retiring a product must keep it in the database (soft delete),
// return 404 for unknown ids, and block it from new sales and purchases.
//
// These tests use a fake Prisma client so they never touch a real database.

const { beforeEach } = require("node:test");
// Each test runs inside business 1, like a logged-in request.
const test = require("./helpers/businessTest");
const assert = require("node:assert/strict");
const path = require("node:path");

// ---- Fake Prisma client -------------------------------------------------
let products;
let calls;
let categories;

const fakeProductModel = {
  // Like Prisma's findMany({ where: { id: { in: [...] } } }) (used by sales).
  findMany: async ({ where }) => products.filter((p) => where.id.in.includes(p.id)),
  // Like the real database: every condition in `where` must match
  // (e.g. id AND isActive).
  findUnique: async ({ where }) =>
    products.find((p) =>
      Object.entries(where).every(([key, value]) => p[key] === value),
    ) || null,
  // Like real Prisma: every condition in `where` must match, otherwise
  // it throws error P2025. Records a call only if a row changed.
  update: async ({ where, data }) => {
    const product = products.find((p) =>
      Object.entries(where).every(([key, value]) => p[key] === value),
    );
    if (!product) {
      const error = new Error("No record was found for an update.");
      error.code = "P2025";
      throw error;
    }
    calls.push({ method: "update", where, data });
    Object.assign(product, data);
    return product;
  },
  // Like the real database: only rows matching EVERY condition in `where`
  // (e.g. id AND isActive) are changed. Records a call only if a row changed.
  updateMany: async ({ where, data }) => {
    const matches = products.filter((p) =>
      Object.entries(where).every(([key, value]) => p[key] === value),
    );
    if (matches.length > 0) calls.push({ method: "updateMany", where, data });
    matches.forEach((p) => Object.assign(p, data));
    return { count: matches.length };
  },
  delete: async (args) => {
    calls.push({ method: "delete", args });
    throw new Error("delete must not be used for products");
  },
  create: async ({ data }) => {
    calls.push({ method: "create", data });
    const product = { id: products.length + 1, ...data };
    products.push(product);
    return product;
  },
};

const fakeCategoryModel = {
  findUnique: async ({ where }) =>
    categories.find((c) => c.id === where.id) || null,
};

// Sales tables: remember what was saved so tests can check it.
let savedSales;
const fakeSalesModel = {
  create: async ({ data }) => {
    const sale = { id: savedSales.length + 1, ...data };
    savedSales.push(sale);
    return sale;
  },
};
const fakeSaleItemsModel = {
  create: async ({ data }) => data,
};

const fakeInventoryModel = {
  findUnique: async ({ where }) => ({
    productId: where.productId,
    quantity: 10,
  }),
  update: async ({ where }) => {
    calls.push({ method: "inventory.update", where });
    return { productId: where.productId, quantity: 9 };
  },
  // Stock is taken with one conditional updateMany (stockService); 10 in stock.
  updateMany: async ({ where }) => {
    calls.push({ method: "inventory.updateMany", where });
    return { count: where.quantity.gte <= 10 ? 1 : 0 };
  },
  upsert: async ({ where }) => {
    calls.push({ method: "inventory.upsert", where });
    return { productId: where.productId, quantity: 11 };
  },
};

const fakeMovementModel = {
  create: async ({ data }) => data,
};

// Audit rows written by the services (one per change), kept apart from
// `calls` so the existing "ONE write" checks still count business writes.
let auditRows = [];
const fakeAuditLogModel = {
  create: async ({ data }) => {
    auditRows.push(data);
    return { id: auditRows.length, ...data };
  },
};

const fakeModels = {
  product: fakeProductModel,
  category: fakeCategoryModel,
  inventory: fakeInventoryModel,
  inventoryMovement: fakeMovementModel,
  sale: fakeSalesModel,
  saleItem: fakeSaleItemsModel,
  auditLog: fakeAuditLogModel,
  // SELECT ... FOR UPDATE on a product row (recordLocks.lockProduct):
  // one row if the product exists, none otherwise.
  $queryRaw: async (_sql, id) =>
    products.some((p) => p.id === id) ? [{ id }] : [],
};

const fakePrisma = {
  ...fakeModels,
  // Sales, purchases and stock-out run inside a transaction; give them the same fakes.
  $transaction: async (fn) => fn(fakeModels),
};

// Changes are audited as the logged-in user; these tests act as user 9.
const ACTOR = { id: 9, ip: "203.0.113.7" };

// Put the fake in Node's module cache before any service loads the real one.
const prismaPath = path.join(__dirname, "..", "src", "config", "prisma.js");
require.cache[prismaPath] = {
  id: prismaPath,
  filename: prismaPath,
  loaded: true,
  exports: fakePrisma,
};

const productService = require("../src/services/productService");
const productController = require("../src/controllers/productController");
const saleService = require("../src/services/saleService");
const purchaseService = require("../src/services/purchaseService");
const inventoryService = require("../src/services/inventoryService");
const saleController = require("../src/controllers/saleController");
const { errorHandler } = require("../src/middleware/errorHandler");
// Prices are exact Decimals; compare them as "500.00" strings.
const { formatMoney } = require("../src/utils/money");

// Express 5 sends errors thrown by async handlers to the error handler.
// Do the same here, since these tests call controllers directly.
// authMiddleware is skipped, so stand in for it: a logged-in user (id only,
// no role, unless the test gives one).
const callController = async (handler, req, res) => {
  req.user = req.user ?? { id: ACTOR.id };
  try {
    await handler(req, res, () => {});
  } catch (error) {
    errorHandler(error, req, res, () => {});
  }
};

// Runs a real product route (input check + controller), skipping only the
// login and role middleware, so tests see what the route really does.
const productRouter = require("../src/routes/productRoutes");
const runProductRoute = async (method, routePath, req) => {
  const layer = productRouter.stack.find(
    (l) => l.route && l.route.path === routePath && l.route.methods[method],
  );
  const handlers = layer.route.stack.slice(2).map((l) => l.handle);
  const res = fakeRes();
  req.user = req.user ?? { id: ACTOR.id }; // stands in for authMiddleware

  for (const handler of handlers) {
    let passedOn = false;
    let error;
    try {
      await handler(req, res, (err) => {
        passedOn = true;
        error = err;
      });
    } catch (thrown) {
      error = thrown;
    }
    if (error) {
      errorHandler(error, req, res, () => {});
      return res;
    }
    if (!passedOn) return res; // handler answered
  }
  return res;
};

// Minimal stand-in for Express's res object.
const fakeRes = () => {
  const res = { statusCode: null, body: null, headersSent: false };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    return res;
  };
  return res;
};

beforeEach(() => {
  products = [
    {
      id: 1,
      name: "Active soap",
      sku: "SOAP-1",
      category_id: 3,
      cost_price: 300,
      selling_price: 500,
      unit: "bar",
      description: "Lavender",
      isActive: true,
    },
    { id: 2, name: "Retired soap", isActive: false, selling_price: 500 },
  ];
  calls = [];
  auditRows = [];
  categories = [
    { id: 3, name: "Soaps", isActive: true },
    { id: 4, name: "Gels", isActive: true },
    { id: 5, name: "Retired", isActive: false },
  ];
  savedSales = [];
});

// ---- Criterion 1: DELETE sets isActive=false via update -----------------
test("DELETE retires the product with update, not delete", async () => {
  const res = fakeRes();
  await callController(
    productController.deleteProduct,
    { params: { id: "1" } },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.isActive, false);
  assert.deepEqual(calls, [
    {
      method: "update",
      where: { id: 1, isActive: true },
      data: { isActive: false },
    },
  ]);
  // The row still exists, so past sales can still reference it.
  assert.ok(products.find((p) => p.id === 1));
});

// ---- Criterion 2: 404 for an unknown id ---------------------------------
test("DELETE returns 404 for an unknown id", async () => {
  const res = fakeRes();
  await callController(
    productController.deleteProduct,
    { params: { id: "999" } },
    res,
  );

  assert.equal(res.statusCode, 404);
  assert.equal(calls.length, 0);
});

test("DELETE returns 400 for an id that is not a number", async () => {
  const res = await runProductRoute("delete", "/:id", {
    params: { id: "abc" },
  });

  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error.code, "VALIDATION_ERROR");
  assert.equal(calls.length, 0);
});

test("service returns null for an unknown id", async () => {
  assert.equal(await productService.deleteProduct(999, ACTOR), null);
});

// ---- Criterion 3: inactive products are blocked -------------------------
test("a new sale with an inactive product is rejected", async () => {
  await assert.rejects(
    saleService.createSale({
      userId: 1,
      items: [{ productId: 2, quantity: 1 }],
    }),
    /inactive/,
  );
});

test("a new purchase with an inactive product is rejected", async () => {
  await assert.rejects(
    purchaseService.createPurchase({
      supplierId: 1,
      userId: 1,
      items: [{ productId: 2, quantity: 1, unitCost: 100 }],
    }),
    /inactive/,
  );
});

// ---- Retired products cannot be edited ----------------------------------
test("PUT on a retired product returns 409 and changes nothing", async () => {
  const res = fakeRes();
  await callController(
    productController.updateProduct,
    { params: { id: "2" }, body: { name: "New name" } },
    res,
  );

  assert.equal(res.statusCode, 409);
  assert.equal(calls.length, 0);
  assert.equal(products.find((p) => p.id === 2).name, "Retired soap");
});

test("PUT on an unknown product returns 404", async () => {
  const res = fakeRes();
  await callController(
    productController.updateProduct,
    { params: { id: "999" }, body: { name: "x" } },
    res,
  );

  assert.equal(res.statusCode, 404);
  assert.equal(calls.length, 0);
});

test("PUT on an active product still works", async () => {
  const res = fakeRes();
  await callController(
    productController.updateProduct,
    { params: { id: "1" }, body: { name: "Better soap" } },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.name, "Better soap");
});

// ---- Stock rules for retired products -----------------------------------
test("stock-in for a retired product is rejected", async () => {
  await assert.rejects(
    inventoryService.stockIn({ productId: 2, quantity: 5, userId: 7 }),
    /inactive/,
  );
  assert.equal(calls.length, 0);
});

test("stock-out for a retired product is still allowed (write off leftovers)", async () => {
  const result = await inventoryService.stockOut({
    productId: 2,
    quantity: 1,
    userId: 7,
  });
  assert.equal(result.movement.type, "OUT");
});

// ---- Restoring a retired product ----------------------------------------
test("PATCH restore brings a retired product back with update", async () => {
  const res = fakeRes();
  await callController(
    productController.restoreProduct,
    { params: { id: "2" } },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.isActive, true);
  assert.deepEqual(calls, [
    {
      method: "update",
      where: { id: 2, isActive: false },
      data: { isActive: true },
    },
  ]);
});

test("PATCH restore returns 404 for an unknown id", async () => {
  const res = fakeRes();
  await callController(
    productController.restoreProduct,
    { params: { id: "999" } },
    res,
  );

  assert.equal(res.statusCode, 404);
  assert.equal(calls.length, 0);
});

test("PATCH restore returns 400 for an id that is not a number", async () => {
  const res = await runProductRoute("patch", "/:id/restore", {
    params: { id: "abc" },
  });

  assert.equal(res.statusCode, 400);
  assert.equal(calls.length, 0);
});

test("full cycle: retire -> blocked -> restore -> usable again", async () => {
  await callController(
    productController.deleteProduct,
    { params: { id: "1" } },
    fakeRes(),
  );
  await assert.rejects(
    inventoryService.stockIn({ productId: 1, quantity: 5, userId: 7 }),
    /inactive/,
  );

  await callController(
    productController.restoreProduct,
    { params: { id: "1" } },
    fakeRes(),
  );

  const res = fakeRes();
  await callController(
    productController.updateProduct,
    { params: { id: "1" }, body: { name: "Back again" } },
    res,
  );
  assert.equal(res.statusCode, 200);
  await inventoryService.stockIn({ productId: 1, quantity: 5, userId: 7 });
});

test("restore route is PATCH /:id/restore and is protected", () => {
  const router = require("../src/routes/productRoutes");
  const layer = router.stack.find(
    (l) => l.route && l.route.path === "/:id/restore",
  );

  assert.ok(layer, "route /:id/restore exists");
  assert.equal(layer.route.methods.patch, true);
  // auth middleware + role middleware + input check + controller
  assert.equal(layer.route.stack.length, 4);
});

// ---- Review fix 1: no race between "check retired" and "update" ---------
test("PUT updates with ONE conditional write (id AND isActive: true)", async () => {
  await productService.updateProduct(1, { name: "Safer soap" }, ACTOR);

  assert.deepEqual(calls, [
    {
      method: "updateMany",
      where: { id: 1, isActive: true },
      data: { name: "Safer soap" },
    },
  ]);
});

test("PUT is refused (409) even if a DELETE lands after an earlier read", async () => {
  // Simulate the race: an earlier read saw the product as active...
  const staleRead = { ...products[0] };
  // ...then a DELETE retired it before the update ran.
  products[0].isActive = false;
  const realFindUnique = fakeProductModel.findUnique;
  fakeProductModel.findUnique = async () => staleRead;

  try {
    await assert.rejects(
      productService.updateProduct(1, { name: "Too late" }, ACTOR),
      (error) => error.statusCode === 409,
    );
  } finally {
    fakeProductModel.findUnique = realFindUnique;
  }

  // The database row was not changed.
  assert.equal(products[0].name, "Active soap");
  assert.equal(calls.length, 0);
});

// ---- Review fix 2: partial updates keep the other fields ----------------
test("PUT with only a name keeps price, cost, SKU, category, unit, description", async () => {
  const res = fakeRes();
  await callController(
    productController.updateProduct,
    { params: { id: "1" }, body: { name: "Renamed soap" } },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.data, {
    id: 1,
    name: "Renamed soap",
    sku: "SOAP-1",
    category_id: 3,
    cost_price: 300,
    selling_price: 500,
    unit: "bar",
    description: "Lavender",
    isActive: true,
  });
});

test("PUT accepts a price of 0 and stores 0, not null", async () => {
  const product = await productService.updateProduct(1, {
    selling_price: 0,
    cost_price: "0",
  }, ACTOR);

  assert.equal(formatMoney(product.selling_price), "0.00");
  assert.equal(formatMoney(product.cost_price), "0.00");
});

// ---- Zero prices on create (0 is falsy, but it is a real price) ----------
test("createProduct stores a price of 0 as 0, not null", async () => {
  const product = await productService.createProduct({
    name: "Free sample",
    sku: "FREE-1",
    category_id: 3,
    cost_price: 0,
    selling_price: "0", // sent as text
  }, ACTOR);

  assert.equal(formatMoney(product.cost_price), "0.00");
  assert.equal(formatMoney(product.selling_price), "0.00");
  assert.deepEqual(
    {
      cost: formatMoney(calls[0].data.cost_price),
      sell: formatMoney(calls[0].data.selling_price),
    },
    { cost: "0.00", sell: "0.00" },
  );
});

test("createProduct still stores a missing price as null", async () => {
  const product = await productService.createProduct({
    name: "No price yet",
    sku: "NOPRICE-1",
  }, ACTOR);

  assert.equal(product.cost_price, null);
  assert.equal(product.selling_price, null);
});

test("POST /api/products with zero prices keeps them as 0.00", async () => {
  const res = await runProductRoute("post", "/", {
    body: {
      name: "Free sample",
      sku: "FREE-2",
      category_id: 3,
      cost_price: 0,
      selling_price: 0,
    },
  });

  assert.equal(res.statusCode, 201);
  assert.equal(formatMoney(res.body.data.cost_price), "0.00");
  assert.equal(formatMoney(res.body.data.selling_price), "0.00");
});

test("a product created with selling price 0 can be sold (it is not 'unset')", async () => {
  const product = await productService.createProduct({
    name: "Free sample",
    sku: "FREE-3",
    category_id: 3,
    cost_price: 0,
    selling_price: 0,
  }, ACTOR);

  const sale = await saleService.createSale({
    userId: 5,
    items: [{ productId: product.id, quantity: 2 }],
  });

  assert.equal(formatMoney(sale.total_amount), "0.00");
});

test("PUT converts number fields sent as text", async () => {
  const product = await productService.updateProduct(1, {
    selling_price: "750",
    category_id: "4",
  }, ACTOR);

  assert.equal(formatMoney(product.selling_price), "750.00");
  assert.equal(product.category_id, 4);
  assert.equal(product.cost_price, 300); // not sent, so unchanged
});

test("PUT can still clear a field when null is sent on purpose", async () => {
  const product = await productService.updateProduct(1, { category_id: null }, ACTOR);

  assert.equal(product.category_id, null);
  assert.equal(product.selling_price, 500);
});

test("PUT with an empty body changes nothing and returns the product", async () => {
  const product = await productService.updateProduct(1, {}, ACTOR);

  assert.equal(product.name, "Active soap");
  assert.equal(calls.length, 0);
});

test("PUT with an empty body on a retired product still returns 409", async () => {
  await assert.rejects(
    productService.updateProduct(2, {}, ACTOR),
    (error) => error.statusCode === 409,
  );
});

test("a renamed product can still be sold (its price was kept)", async () => {
  await productService.updateProduct(1, { name: "Renamed soap" }, ACTOR);
  const sale = await saleService.createSale({
    userId: 5,
    items: [{ productId: 1, quantity: 1 }],
  });

  assert.equal(formatMoney(sale.total_amount), "500.00");
});

// ---- Review fix 3: the seller comes from the login, not the body --------
test("createSale saves the logged-in user, ignoring userId in the body", async () => {
  const res = fakeRes();
  await saleController.createSale(
    {
      user: { id: 7, role: "STAFF" },
      body: { userId: 1, items: [{ productId: 1, quantity: 1 }] },
    },
    res,
  );

  assert.equal(res.statusCode, 201);
  assert.equal(savedSales.length, 1);
  assert.equal(savedSales[0].user_id, 7);
});

test("createSale without a user id is rejected and saves nothing", async () => {
  await assert.rejects(
    saleService.createSale({ items: [{ productId: 1, quantity: 1 }] }),
    /logged-in user is required/,
  );
  assert.equal(savedSales.length, 0);
});

// ---- Review item 5: GET /api/products/:id -------------------------------
test("GET returns 400 for an id that is not a number", async () => {
  const res = await runProductRoute("get", "/:id", {
    params: { id: "abc" },
    user: { role: "ADMIN" },
  });

  assert.equal(res.statusCode, 400);
});

test("GET through the route turns the id into a number and finds the product", async () => {
  const res = await runProductRoute("get", "/:id", {
    params: { id: "1" },
    user: { role: "STAFF" },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.id, 1);
});

test("PUT through the route drops unknown fields such as isActive", async () => {
  const res = await runProductRoute("put", "/:id", {
    params: { id: "1" },
    body: { name: "Clean soap", isActive: false, hacker: true },
  });

  assert.equal(res.statusCode, 200);
  assert.deepEqual(calls[0].data, { name: "Clean soap" });
  assert.equal(products[0].isActive, true);
});

test("GET lets an ADMIN look up a retired product", async () => {
  const res = fakeRes();
  await callController(
    productController.getProductById,
    { params: { id: "2" }, user: { role: "ADMIN" } },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.isActive, false);
});

test("GET hides a retired product from MANAGER and STAFF (404)", async () => {
  for (const role of ["MANAGER", "STAFF"]) {
    const res = fakeRes();
    await callController(
      productController.getProductById,
      { params: { id: "2" }, user: { role } },
      res,
    );
    assert.equal(res.statusCode, 404, role);
  }
});

test("GET still returns an active product to everyone", async () => {
  const res = fakeRes();
  await callController(
    productController.getProductById,
    { params: { id: "1" }, user: { role: "STAFF" } },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.name, "Active soap");
});

// ---- Review: delete/restore are atomic and report no-ops ----------------
test("DELETE on an already retired product returns 409 and writes nothing", async () => {
  const res = fakeRes();
  await callController(
    productController.deleteProduct,
    { params: { id: "2" } },
    res,
  );

  assert.equal(res.statusCode, 409);
  assert.match(res.body.error.message, /already retired/);
  assert.equal(calls.length, 0);
});

test("PATCH restore on an active product returns 409 and writes nothing", async () => {
  const res = fakeRes();
  await callController(
    productController.restoreProduct,
    { params: { id: "1" } },
    res,
  );

  assert.equal(res.statusCode, 409);
  assert.match(res.body.error.message, /already active/);
  assert.equal(calls.length, 0);
});

test("DELETE never throws a 500 if the product vanishes mid-request", async () => {
  // update on a missing row throws Prisma error P2025. The service
  // catches it and returns null, which becomes a clean 404 (not a 500).
  const res = fakeRes();
  await callController(
    productController.deleteProduct,
    { params: { id: "999" } },
    res,
  );

  assert.equal(res.statusCode, 404);
});

test("DELETE success uses only ONE database call", async () => {
  let findUniqueCalls = 0;
  const originalFind = fakeProductModel.findUnique;
  fakeProductModel.findUnique = async (args) => {
    findUniqueCalls += 1;
    return originalFind(args);
  };
  try {
    const res = fakeRes();
    await callController(
      productController.deleteProduct,
      { params: { id: "1" } },
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.equal(calls.length, 1); // the single update
    assert.equal(findUniqueCalls, 0); // no extra read-back
  } finally {
    fakeProductModel.findUnique = originalFind;
  }
});

test("a database error other than P2025 is not hidden", async () => {
  const originalConsoleError = console.error;
  console.error = () => {};
  const originalUpdate = fakeProductModel.update;
  fakeProductModel.update = async () => {
    throw new Error("connection lost");
  };
  try {
    const res = fakeRes();
    await callController(
      productController.deleteProduct,
      { params: { id: "1" } },
      res,
    );

    assert.equal(res.statusCode, 500);
  } finally {
    fakeProductModel.update = originalUpdate;
    console.error = originalConsoleError;
  }
});

// ---- Review: PORT comes from the environment ----------------------------
test("server.js reads PORT from the environment", () => {
  const fs = require("node:fs");
  const server = fs.readFileSync(
    path.join(__dirname, "..", "src", "server.js"),
    "utf8",
  );

  // Either process.env.PORT or the validated env.PORT (src/config/env.js).
  assert.match(server, /env\.PORT/);
  assert.doesNotMatch(server, /listen\(5000/);
});

// ---- Product category must exist and be active -------------------------
const newProduct = {
  name: "Mint soap",
  sku: "SOAP-2",
  cost_price: "100",
  selling_price: "200",
};

test("POST with a category that does not exist is 404 and saves nothing", async () => {
  const res = await runProductRoute("post", "/", {
    body: { ...newProduct, category_id: "99" },
  });

  assert.equal(res.statusCode, 404);
  assert.equal(res.body.error.code, "NOT_FOUND");
  assert.equal(res.body.error.message, "Category 99 not found");
  assert.equal(calls.length, 0);
});

test("POST with a retired category is 409 and saves nothing", async () => {
  const res = await runProductRoute("post", "/", {
    body: { ...newProduct, category_id: 5 },
  });

  assert.equal(res.statusCode, 409);
  assert.equal(res.body.error.code, "CONFLICT");
  assert.match(res.body.error.message, /Category 5 is inactive/);
  assert.equal(calls.length, 0);
});

test("POST with an active category creates the product", async () => {
  const res = await runProductRoute("post", "/", {
    body: { ...newProduct, category_id: 3 },
  });

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.data.category_id, 3);
  assert.equal(calls[0].method, "create");
});

test("PUT moving a product to a category that does not exist is 404", async () => {
  const res = await runProductRoute("put", "/:id", {
    params: { id: "1" },
    body: { category_id: 99 },
  });

  assert.equal(res.statusCode, 404);
  assert.equal(calls.length, 0);
  assert.equal(products[0].category_id, 3); // unchanged
});

test("PUT moving a product to a retired category is 409", async () => {
  const res = await runProductRoute("put", "/:id", {
    params: { id: "1" },
    body: { category_id: 5 },
  });

  assert.equal(res.statusCode, 409);
  assert.equal(calls.length, 0);
  assert.equal(products[0].category_id, 3); // unchanged
});

test("PUT without category_id still works when the current category was retired", async () => {
  categories.find((c) => c.id === 3).isActive = false; // product 1's category

  const res = await runProductRoute("put", "/:id", {
    params: { id: "1" },
    body: { name: "Renamed soap" },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.name, "Renamed soap");
});

test("PUT with category_id null clears the category without a lookup", async () => {
  const res = await runProductRoute("put", "/:id", {
    params: { id: "1" },
    body: { category_id: null },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.category_id, null);
});
