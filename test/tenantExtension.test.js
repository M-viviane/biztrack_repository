// src/config/tenantExtension.js: every Prisma operation on business data is
// scoped to the current business, and anything it cannot scope is refused.
// The pure scopeArgs() is checked here for every operation shape; the
// extension itself is checked with a stand-in Prisma (no database).
// test/tenancy.db.test.js checks the same on real PostgreSQL.

const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
  TENANT_MODELS,
  businessScopeExtension,
  scopeArgs,
} = require("../src/config/tenantExtension");
const {
  TenantContextError,
  runAsSystem,
  runWithBusiness,
} = require("../src/config/tenantContext");

const B = 5;
const RELATIONS = new Set(["category", "inventory", "business"]);
const scope = (operation, args, model = "Product") =>
  scopeArgs({ model, operation, args, businessId: B, relationFields: RELATIONS });

test("reads, counts, aggregates and groupBy get the business in their where", () => {
  for (const operation of [
    "findUnique",
    "findUniqueOrThrow",
    "findFirst",
    "findFirstOrThrow",
    "findMany",
    "count",
    "aggregate",
    "groupBy",
  ]) {
    assert.deepEqual(
      scope(operation, { where: { id: 1 } }).where,
      { id: 1, businessId: B },
      operation,
    );
    // No where at all (e.g. count()) is scoped too.
    assert.deepEqual(scope(operation, undefined).where, { businessId: B }, operation);
  }
});

test("the other parts of a query are kept as they are", () => {
  const args = {
    where: { sku: "SAM001" },
    select: { id: true },
    orderBy: { id: "asc" },
    take: 5,
  };
  assert.deepEqual(scope("findMany", args), { ...args, where: { sku: "SAM001", businessId: B } });
  // The caller's object is not changed.
  assert.deepEqual(args.where, { sku: "SAM001" });
});

test("update, updateMany, delete and deleteMany only reach this business", () => {
  for (const operation of ["update", "updateMany", "updateManyAndReturn"]) {
    const scoped = scope(operation, { where: { id: 9 }, data: { name: "x" } });
    assert.deepEqual(scoped.where, { id: 9, businessId: B }, operation);
    assert.deepEqual(scoped.data, { name: "x" }, operation);
  }
  for (const operation of ["delete", "deleteMany"]) {
    assert.deepEqual(scope(operation, { where: { id: 9 } }).where, { id: 9, businessId: B });
  }
});

test("creates get the business; createMany sets it on every row", () => {
  assert.deepEqual(scope("create", { data: { sku: "A" } }).data, { sku: "A", businessId: B });
  assert.deepEqual(scope("createMany", { data: [{ sku: "A" }, { sku: "B" }] }).data, [
    { sku: "A", businessId: B },
    { sku: "B", businessId: B },
  ]);
  assert.deepEqual(scope("createManyAndReturn", { data: { sku: "A" } }).data, {
    sku: "A",
    businessId: B,
  });
  // Naming the current business is allowed (the seed does).
  assert.deepEqual(scope("create", { data: { sku: "A", businessId: B } }).data, {
    sku: "A",
    businessId: B,
  });
});

test("upsert: scoped where, business on create, no move on update", () => {
  const scoped = scope(
    "upsert",
    { where: { productId: 1 }, create: { productId: 1, quantity: 2 }, update: { quantity: 3 } },
    "Inventory",
  );
  assert.deepEqual(scoped.where, { productId: 1, businessId: B });
  assert.deepEqual(scoped.create, { productId: 1, quantity: 2, businessId: B });
  assert.deepEqual(scoped.update, { quantity: 3 });
});

test("naming another business is refused in where, create, update and upsert", () => {
  const cases = [
    ["findMany", { where: { businessId: 6 } }],
    ["findUnique", { where: { id: 1, businessId: 6 } }],
    ["count", { where: { businessId: 6 } }],
    ["deleteMany", { where: { businessId: 6 } }],
    ["create", { data: { sku: "A", businessId: 6 } }],
    ["createMany", { data: [{ sku: "A" }, { sku: "B", businessId: 6 }] }],
    ["update", { where: { id: 1 }, data: { businessId: 6 } }],
    ["updateMany", { where: {}, data: { businessId: 6 } }],
    ["upsert", { where: { id: 1 }, create: { businessId: 6 }, update: {} }],
    ["upsert", { where: { id: 1 }, create: {}, update: { businessId: 6 } }],
    ["upsert", { where: { id: 1, businessId: 6 }, create: {}, update: {} }],
  ];
  for (const [operation, args] of cases) {
    assert.throws(() => scope(operation, args), TenantContextError, JSON.stringify([operation, args]));
  }
});

test("a businessId given as an operator object (not a plain id) is refused", () => {
  for (const businessId of [{ not: B }, { in: [B, 6] }, { gt: 0 }]) {
    assert.throws(() => scope("findMany", { where: { businessId } }), TenantContextError);
  }
});

test("nested writes through relations are refused (they would bypass the scope)", () => {
  const cases = [
    ["create", { data: { sku: "A", category: { connect: { id: 1 } } } }],
    ["create", { data: { sku: "A", inventory: { create: { quantity: 1 } } } }],
    ["createMany", { data: [{ sku: "A", category: { connect: { id: 1 } } }] }],
    ["update", { where: { id: 1 }, data: { category: { disconnect: true } } }],
    ["update", { where: { id: 1 }, data: { business: { connect: { id: 6 } } } }],
    ["upsert", { where: { id: 1 }, create: { category: { connect: { id: 1 } } }, update: {} }],
    ["upsert", { where: { id: 1 }, create: {}, update: { category: { connect: { id: 2 } } } }],
  ];
  for (const [operation, args] of cases) {
    assert.throws(() => scope(operation, args), /nested write/, operation);
  }
});

test("an operation it does not know is refused, not passed through", () => {
  assert.throws(() => scope("findRaw", {}), /cannot be scoped/);
  assert.throws(() => scope("aggregateRaw", {}), /cannot be scoped/);
  assert.throws(() => scope("somethingNew", {}), /cannot be scoped/);
});

test("malformed where or data is refused", () => {
  assert.throws(() => scope("findMany", { where: "id = 1" }), TenantContextError);
  assert.throws(() => scope("create", { data: null }), TenantContextError);
  assert.throws(() => scope("update", { where: { id: 1 } }), TenantContextError);
});

test("every business table is scoped; the global ones are not", () => {
  assert.deepEqual([...TENANT_MODELS].sort(), [
    "AuditLog",
    "Category",
    "Expense",
    "Inventory",
    "InventoryMovement",
    "Product",
    "Purchase",
    "PurchaseItem",
    "Sale",
    "SaleItem",
    "SaleReturn",
    "SaleReturnItem",
    "Supplier",
    "User",
  ]);
  for (const global of ["Business", "Role", "RefreshToken"]) {
    assert.equal(TENANT_MODELS.has(global), false, global);
  }
});

// ---- the extension, with a stand-in Prisma namespace -----------------------

// Captures the hook the extension registers, so it can be called directly.
const fakePrisma = {
  dmmf: {
    datamodel: {
      models: [
        {
          name: "Product",
          fields: [
            { name: "id", kind: "scalar" },
            { name: "category", kind: "object" },
          ],
        },
      ],
    },
  },
  defineExtension: (definition) => definition,
};
const hook = businessScopeExtension(fakePrisma).query.$allModels.$allOperations;

const run = (model, operation, args) =>
  hook({ model, operation, args, query: async (finalArgs) => finalArgs });

test("with no business in context a business query throws and never runs", async () => {
  let ran = false;
  await assert.rejects(
    hook({
      model: "Product",
      operation: "findMany",
      args: {},
      query: async () => {
        ran = true;
      },
    }),
    /ran without a business in context/,
  );
  assert.equal(ran, false);
});

test("inside a business the query runs with the business added", async () => {
  const args = await runWithBusiness(B, () => run("Product", "findMany", { where: { id: 1 } }));
  assert.deepEqual(args.where, { id: 1, businessId: B });
});

test("relation names come from Prisma's schema description", async () => {
  await assert.rejects(
    runWithBusiness(B, () =>
      run("Product", "create", { data: { category: { connect: { id: 1 } } } }),
    ),
    /nested write on "category"/,
  );
});

test("global models and explicit system work run unchanged", async () => {
  assert.deepEqual(await run("Role", "findMany", { where: { name: "ADMIN" } }), {
    where: { name: "ADMIN" },
  });
  assert.deepEqual(await run("RefreshToken", "updateMany", { where: { id: 1 }, data: {} }), {
    where: { id: 1 },
    data: {},
  });
  const args = await runAsSystem("test: system", () =>
    run("User", "findUnique", { where: { email: "a@b.c" } }),
  );
  assert.deepEqual(args, { where: { email: "a@b.c" } });
});
