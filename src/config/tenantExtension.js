// A Prisma Client extension that keeps every query inside the current
// business (src/config/tenantContext.js).
//
// For every model that holds business data:
// - reads, counts, aggregates, updates and deletes get
//   `businessId = <current business>` added to their where. A record of
//   another business is simply "not found" (404), and update/delete of it
//   fails with P2025 (also 404);
// - creates get businessId set; upserts get both;
// - a query that names another business, tries to move a record to another
//   business, or uses a nested write (which this extension cannot scope)
//   throws;
// - with no business in context it throws: nothing ever runs unscoped by
//   accident. runAsSystem(...) is the only, explicit way around it.
//
// What this extension does NOT see: raw SQL ($queryRaw / $executeRaw) and
// relations loaded with include/select. Raw SQL adds business_id itself
// (checked by test/rawSqlScoped.test.js); included relations are safe
// because composite foreign keys make every link stay inside one business.
// Decisions: docs/adr/0005-business-data-isolation.md

const { TenantContextError, getTenantScope } = require("./tenantContext");

// Prisma model names of the tables that belong to a business. Role,
// RefreshToken and Business itself are global.
const TENANT_MODELS = new Set([
  "Category",
  "Product",
  "Inventory",
  "InventoryMovement",
  "Supplier",
  "Purchase",
  "PurchaseItem",
  "Sale",
  "SaleItem",
  "SaleReturn",
  "SaleReturnItem",
  "Expense",
  "User",
  "AuditLog",
]);

const FIELD = "businessId";

const WHERE_OPERATIONS = new Set([
  "findUnique",
  "findUniqueOrThrow",
  "findFirst",
  "findFirstOrThrow",
  "findMany",
  "count",
  "aggregate",
  "groupBy",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "delete",
  "deleteMany",
]);

const CREATE_OPERATIONS = new Set([
  "create",
  "createMany",
  "createManyAndReturn",
]);

const UPDATE_DATA_OPERATIONS = new Set([
  "update",
  "updateMany",
  "updateManyAndReturn",
]);

const isPlainObject = (value) =>
  value !== null &&
  typeof value === "object" &&
  Object.getPrototypeOf(value) === Object.prototype;

const fail = (model, operation, message) => {
  throw new TenantContextError(`${model}.${operation}: ${message}`);
};

const scopeWhere = (model, operation, where, businessId) => {
  if (where !== undefined && !isPlainObject(where)) {
    fail(model, operation, "where must be an object");
  }
  const given = where?.[FIELD];
  if (given !== undefined && given !== businessId) {
    fail(model, operation, "a query cannot name another business");
  }
  return { ...where, [FIELD]: businessId };
};

// Nested writes (data.relation = { create / connect / ... }) would reach
// other tables without passing through this extension, so they are refused.
const checkNoNestedWrites = (model, operation, data, relationFields) => {
  for (const key of Object.keys(data)) {
    if (relationFields.has(key)) {
      fail(
        model,
        operation,
        `nested write on "${key}" is not allowed; write related rows with their own query`,
      );
    }
  }
};

const withBusiness = (model, operation, data, businessId, relationFields) => {
  if (!isPlainObject(data)) fail(model, operation, "data must be an object");
  checkNoNestedWrites(model, operation, data, relationFields);
  const given = data[FIELD];
  if (given !== undefined && given !== businessId) {
    fail(model, operation, "cannot create a record for another business");
  }
  return { ...data, [FIELD]: businessId };
};

const checkUpdateData = (model, operation, data, businessId, relationFields) => {
  if (!isPlainObject(data)) fail(model, operation, "data must be an object");
  checkNoNestedWrites(model, operation, data, relationFields);
  const given = data[FIELD];
  if (given !== undefined && given !== businessId) {
    fail(model, operation, "cannot move a record to another business");
  }
};

// Returns the arguments with the business scope applied. Pure, so it is
// unit-tested directly (test/tenantExtension.test.js).
const scopeArgs = ({ model, operation, args, businessId, relationFields }) => {
  const scoped = { ...(args ?? {}) };

  if (WHERE_OPERATIONS.has(operation)) {
    scoped.where = scopeWhere(model, operation, scoped.where, businessId);
    if (UPDATE_DATA_OPERATIONS.has(operation)) {
      checkUpdateData(model, operation, scoped.data, businessId, relationFields);
    }
    return scoped;
  }

  if (CREATE_OPERATIONS.has(operation)) {
    scoped.data = Array.isArray(scoped.data)
      ? scoped.data.map((row) =>
          withBusiness(model, operation, row, businessId, relationFields),
        )
      : withBusiness(model, operation, scoped.data, businessId, relationFields);
    return scoped;
  }

  if (operation === "upsert") {
    scoped.where = scopeWhere(model, operation, scoped.where, businessId);
    scoped.create = withBusiness(
      model,
      operation,
      scoped.create,
      businessId,
      relationFields,
    );
    checkUpdateData(model, operation, scoped.update, businessId, relationFields);
    return scoped;
  }

  // An operation this file does not know how to scope: refuse it rather
  // than let it run across businesses.
  return fail(model, operation, "this operation cannot be scoped to a business");
};

// relation field names per model, from Prisma's own description of the schema
const relationFieldsByModel = (Prisma) => {
  const map = new Map();
  for (const model of Prisma.dmmf.datamodel.models) {
    map.set(
      model.name,
      new Set(
        model.fields
          .filter((field) => field.kind === "object")
          .map((field) => field.name),
      ),
    );
  }
  return map;
};

const businessScopeExtension = (Prisma, tenantModels = TENANT_MODELS) => {
  const relations = relationFieldsByModel(Prisma);

  return Prisma.defineExtension({
    name: "business-scope",
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          if (!tenantModels.has(model)) return query(args);

          const scope = getTenantScope();
          if (scope && scope.system) return query(args);
          if (!scope || !scope.businessId) {
            fail(model, operation, "ran without a business in context");
          }

          return query(
            scopeArgs({
              model,
              operation,
              args,
              businessId: scope.businessId,
              relationFields: relations.get(model) ?? new Set(),
            }),
          );
        },
      },
    },
  });
};

module.exports = {
  TENANT_MODELS,
  businessScopeExtension,
  scopeArgs,
};
