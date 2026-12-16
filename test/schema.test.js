// The schema is consistent and constrained (docs/adr/0002-consistent-constrained-schema.md):
// naming, NOT NULL, defaults, @updatedAt, UNIQUE, and the CHECK constraints in
// the migration. Plus: a CHECK violation from the database is a 409, not a 500.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { errorHandler } = require("../src/middleware/errorHandler");

const root = path.join(__dirname, "..");
const schema = fs.readFileSync(
  path.join(root, "prisma", "schema.prisma"),
  "utf8",
);

const migrationsDir = path.join(root, "prisma", "migrations");
const migrationFolder = fs
  .readdirSync(migrationsDir)
  .find((name) => name.endsWith("_consistent_schema"));
const sql = migrationFolder
  ? fs.readFileSync(
      path.join(migrationsDir, migrationFolder, "migration.sql"),
      "utf8",
    )
  : "";

const businessFolder = fs
  .readdirSync(migrationsDir)
  .find((name) => name.endsWith("_business_data_isolation"));
const businessSql = businessFolder
  ? fs.readFileSync(
      path.join(migrationsDir, businessFolder, "migration.sql"),
      "utf8",
    )
  : "";

// { ModelName: "model body" }
const models = Object.fromEntries(
  [...schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)].map((m) => [
    m[1],
    m[2],
  ]),
);

// The line of a field in a model, e.g. field("Category", "name").
const field = (model, name) => {
  const line = models[model]
    .split("\n")
    .find((l) => new RegExp(`^\\s*${name}\\s`).test(l));
  assert.ok(line, `${model}.${name} exists`);
  return line.trim();
};

const SNAKE = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;

// ---- Naming -------------------------------------------------------------------
test("every model is PascalCase and mapped to a snake_case table", () => {
  assert.ok(Object.keys(models).length >= 13);
  for (const [name, body] of Object.entries(models)) {
    assert.match(name, /^[A-Z][A-Za-z]*$/, `${name} is PascalCase`);
    const table = /@@map\("([^"]+)"\)/.exec(body);
    assert.ok(table, `${name} has @@map`);
    assert.match(table[1], SNAKE, `${name} table "${table[1]}" is snake_case`);
  }
});

test("every column is snake_case: camelCase fields use @map", () => {
  for (const [name, body] of Object.entries(models)) {
    for (const line of body.split("\n")) {
      const m =
        /^\s*(\w+)\s+(String|Int|Boolean|DateTime|Decimal|InventoryMovementType)\b/.exec(
          line,
        );
      if (!m) continue;
      const mapped = /@map\("([^"]+)"\)/.exec(line);
      const column = mapped ? mapped[1] : m[1];
      assert.match(
        column,
        SNAKE,
        `${name}.${m[1]} column "${column}" is snake_case`,
      );
    }
  }
});

test("the typo columns are gone", () => {
  assert.doesNotMatch(schema, /datee|total amount/);
  field("Purchase", "purchase_date");
  field("Purchase", "total_amount");
  assert.match(sql, /RENAME COLUMN "purchase datee" TO "purchase_date"/);
  assert.match(sql, /RENAME COLUMN "total amount" TO "total_amount"/);
});

// ---- NOT NULL -----------------------------------------------------------------
test("names, line-item foreign keys and quantities are required", () => {
  const required = [
    ["Category", "name"],
    ["Product", "name"],
    ["Supplier", "name"],
    ["Role", "name"],
    ["User", "name"],
    ["PurchaseItem", "purchase_id"],
    ["PurchaseItem", "product_id"],
    ["PurchaseItem", "quantity"],
    ["PurchaseItem", "unit_cost"],
    ["PurchaseItem", "total_cost"],
    ["SaleItem", "sale_id"],
    ["SaleItem", "product_id"],
    ["SaleItem", "quantity"],
    ["SaleItem", "unit_price"],
    ["SaleItem", "total_price"],
  ];
  for (const [model, name] of required) {
    assert.doesNotMatch(
      field(model, name),
      /^\w+\s+\w+\?/,
      `${model}.${name} is not optional`,
    );
  }
});

// ---- Timestamps ---------------------------------------------------------------
test("every created_at is a required timestamptz that defaults to now()", () => {
  let count = 0;
  for (const [name, body] of Object.entries(models)) {
    for (const line of body.split("\n")) {
      if (!/^\s*(created_at|createdAt)\s/.test(line)) continue;
      count += 1;
      assert.match(
        line,
        /DateTime\s+@default\(now\(\)\).*@db\.Timestamptz\(6\)/,
        `${name}: ${line.trim()}`,
      );
    }
  }
  assert.ok(count >= 10, `found ${count} created_at fields`);
  assert.match(
    field("Supplier", "created_at"),
    /DateTime\s+@default\(now\(\)\)/,
  );
  assert.match(
    sql,
    /"suppliers"\s+ALTER COLUMN "created_at" SET DATA TYPE TIMESTAMPTZ\(6\)/,
  );
});

test("every updatedAt uses @updatedAt", () => {
  const lines = schema
    .split("\n")
    .filter((l) => /^\s*(updatedAt|updated_at)\s/.test(l));
  assert.equal(lines.length, 3); // User, Inventory, Expense
  for (const line of lines) {
    assert.match(line, /@updatedAt/, line.trim());
  }
});

// ---- UNIQUE -------------------------------------------------------------------
test("category names are unique per business, role names are unique", () => {
  // Since docs/adr/0005-business-data-isolation.md two businesses may both
  // have a "Drinks" category, so the rule is (business, name).
  assert.doesNotMatch(field("Category", "name"), /@unique/);
  assert.match(models.Category, /@@unique\(\[businessId, name\]\)/);
  assert.match(
    businessSql,
    /CREATE UNIQUE INDEX "categories_business_id_name_key" ON "categories"\("business_id", "name"\)/,
  );
  assert.match(businessSql, /DROP INDEX "categories_name_key"/);
  assert.match(field("Role", "name"), /@unique/);
  assert.match(
    sql,
    /CREATE UNIQUE INDEX "categories_name_key" ON "categories"\("name"\)/,
  );
  assert.match(
    sql,
    /CREATE UNIQUE INDEX "roles_name_key" ON "roles"\("name"\)/,
  );
});

// ---- Migration ----------------------------------------------------------------
test("the migration adds the CHECK constraints", () => {
  assert.ok(migrationFolder, "consistent_schema migration exists");
  const checks = {
    purchase_items_quantity_check: '"quantity" > 0',
    sale_items_quantity_check: '"quantity" > 0',
    inventory_quantity_check: '"quantity" >= 0',
    inventory_movements_quantity_check: '"quantity" > 0',
    product_cost_price_check: '"cost_price" >= 0',
    product_selling_price_check: '"selling_price" >= 0',
    purchase_items_unit_cost_check: '"unit_cost" >= 0',
    purchase_items_total_cost_check: '"total_cost" >= 0',
    sale_items_unit_price_check: '"unit_price" >= 0',
    sale_items_total_price_check: '"total_price" >= 0',
    purchases_total_amount_check: '"total_amount" >= 0',
    sales_total_amount_check: '"total_amount" >= 0',
    expenses_amount_check: '"amount" > 0',
  };
  for (const [name, rule] of Object.entries(checks)) {
    assert.ok(
      sql.includes(`ADD CONSTRAINT "${name}" CHECK (${rule})`),
      `${name} CHECK (${rule})`,
    );
  }
});

test("the migration stops on bad rows before changing anything", () => {
  const guard = sql.indexOf("RAISE EXCEPTION");
  const firstChange = sql.search(/^ALTER TABLE/m);
  assert.ok(guard > 0, "has a guard");
  assert.ok(guard < firstChange, "guard runs before the first ALTER TABLE");
  assert.ok(
    guard < sql.indexOf('UPDATE "categories" c'),
    "and before renaming duplicates",
  );
  // No BEGIN/COMMIT: Postgres runs the file as one implicit transaction,
  // and the guard's message reaches Prisma (see the money migration).
  assert.doesNotMatch(sql, /^\s*(BEGIN|COMMIT)\s*;/m);
});

test("the migration renames columns instead of dropping them", () => {
  assert.doesNotMatch(sql, /DROP COLUMN|DROP TABLE/);
});

// ---- CHECK violation -> 409 ---------------------------------------------------
// What Prisma 7 with @prisma/adapter-pg throws for Postgres 23514.
const checkViolation = (constraint, table) =>
  Object.assign(new Error("Database error"), {
    code: "P2039",
    meta: {
      modelName: "Inventory",
      driverAdapterError: {
        name: "DriverAdapterError",
        cause: {
          originalCode: "23514",
          originalMessage: `new row for relation "${table}" violates check constraint "${constraint}"`,
          kind: "postgres",
        },
      },
    },
  });

const respond = (err) => {
  const res = {
    headersSent: false,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  errorHandler(err, {}, res, () => {});
  return res;
};

test("stock going below 0 in the database is a 409 Insufficient stock", () => {
  const res = respond(checkViolation("inventory_quantity_check", "inventory"));

  assert.equal(res.statusCode, 409);
  assert.deepEqual(res.body, {
    error: {
      code: "CONFLICT",
      message: "Insufficient stock: stock cannot go below 0",
      details: { constraint: "inventory_quantity_check" },
    },
  });
});

test("other CHECK violations are a 409 with a plain message, never Prisma's", () => {
  const quantity = respond(
    checkViolation("sale_items_quantity_check", "sale_items"),
  );
  assert.equal(quantity.statusCode, 409);
  assert.equal(quantity.body.error.message, "Quantity must be greater than 0");

  const price = respond(checkViolation("product_cost_price_check", "product"));
  assert.equal(price.statusCode, 409);
  assert.equal(price.body.error.message, "Amounts cannot be negative");
  assert.doesNotMatch(JSON.stringify(price.body), /violates|relation/);
});

test("a database error that is not a CHECK violation is still a 500", () => {
  const original = console.error;
  console.error = () => {};
  try {
    const err = Object.assign(new Error("boom"), {
      code: "P2039",
      meta: { driverAdapterError: { cause: { originalCode: "42P01" } } },
    });
    assert.equal(respond(err).statusCode, 500);
  } finally {
    console.error = original;
  }
});
