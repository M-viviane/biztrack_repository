-- A consistent, constrained schema.
-- See docs/adr/0002-consistent-constrained-schema.md.
--
-- 1. Typo columns renamed: purchases."purchase datee" -> purchase_date,
--    purchases."total amount" -> total_amount.
-- 2. snake_case everywhere: tables "Inventory" -> inventory and
--    "Expense" -> expenses; camelCase columns (isActive, productId, ...) ->
--    snake_case. Prisma keeps the old field names through @map, so the API
--    is unchanged. Indexes and constraints get Prisma's default names.
-- 3. Required fields NOT NULL: names, line-item foreign keys, quantities,
--    line and header money, dates.
-- 4. created_at defaults to now() everywhere; suppliers.created_at becomes
--    a TIMESTAMPTZ; inventory_movements.created_at becomes TIMESTAMPTZ
--    (its values were UTC, Prisma's convention for TIMESTAMP).
-- 5. CHECK constraints: line quantity > 0, inventory quantity >= 0,
--    movement quantity > 0, money >= 0 (expense amount > 0).
-- 6. Category name and role name are UNIQUE.
--
-- Written by hand: Prisma would drop and re-add renamed columns (losing
-- their data) instead of renaming them.
--
-- No data is lost:
-- - The guard below stops the migration, and changes nothing, if a row
--   would break a new rule (a missing name, a line without a product, a
--   negative price, ...). It lists every such row. Fix them by hand, then
--   run it again (see README "If a migration stops").
-- - Categories that share a name (ignoring case and spaces) cannot all keep
--   it. One keeps it (the active one, then the one with most products, then
--   the oldest); the others are renamed "<name> (duplicate #<id>)". No row
--   is deleted and products keep their category. An admin can rename them.
-- - Empty created_at values are filled: suppliers with their first
--   purchase's date (or now), other tables with now() (there are none in
--   existing data, but staging may differ).
-- All or nothing: Postgres runs this file as one implicit transaction.
-- There is deliberately no BEGIN/COMMIT (see the money migration).

-- ---------------------------------------------------------------------
-- Guard: stop, with a list, before changing anything.
-- ---------------------------------------------------------------------
DO $$
DECLARE
  problems TEXT;
  bad_dates TEXT := '';
  supplier RECORD;
BEGIN
  -- suppliers.created_at is text: every non-empty value must be a date.
  FOR supplier IN
    SELECT id, "created_at" AS value FROM "suppliers"
     WHERE "created_at" IS NOT NULL AND btrim("created_at") <> ''
  LOOP
    BEGIN
      PERFORM supplier.value::timestamptz;
    EXCEPTION WHEN others THEN
      bad_dates := bad_dates || '; suppliers ' || supplier.id
        || ' created_at is not a date: ' || quote_literal(supplier.value);
    END;
  END LOOP;

  SELECT string_agg(problem, '; ') INTO problems FROM (
    SELECT 'categories ' || id || ' name is empty' AS problem
      FROM "categories" WHERE "name" IS NULL
    UNION ALL
    SELECT 'product ' || id || ' name is empty'
      FROM "product" WHERE "name" IS NULL
    UNION ALL
    SELECT 'suppliers ' || id || ' name is empty'
      FROM "suppliers" WHERE "name" IS NULL
    UNION ALL
    SELECT 'roles ' || id || ' name is empty'
      FROM "roles" WHERE "name" IS NULL
    UNION ALL
    SELECT 'users ' || id || ' name is empty'
      FROM "users" WHERE "name" IS NULL
    UNION ALL
    SELECT 'roles name ' || quote_literal("name") || ' is used ' || count(*) || ' times'
      FROM "roles" WHERE "name" IS NOT NULL GROUP BY "name" HAVING count(*) > 1
    UNION ALL
    SELECT 'purchase_items ' || id || ' has no purchase_id'
      FROM "purchase_items" WHERE "purchase_id" IS NULL
    UNION ALL
    SELECT 'purchase_items ' || id || ' has no product_id'
      FROM "purchase_items" WHERE "product_id" IS NULL
    UNION ALL
    SELECT 'purchase_items ' || id || ' quantity is ' || coalesce("quantity"::text, 'empty')
      FROM "purchase_items" WHERE "quantity" IS NULL OR "quantity" <= 0
    UNION ALL
    SELECT 'purchase_items ' || id || ' unit_cost is ' || coalesce("unit_cost"::text, 'empty')
      FROM "purchase_items" WHERE "unit_cost" IS NULL OR "unit_cost" < 0
    UNION ALL
    SELECT 'purchase_items ' || id || ' total_cost is ' || coalesce("total_cost"::text, 'empty')
      FROM "purchase_items" WHERE "total_cost" IS NULL OR "total_cost" < 0
    UNION ALL
    SELECT 'sale_items ' || id || ' has no sale_id'
      FROM "sale_items" WHERE "sale_id" IS NULL
    UNION ALL
    SELECT 'sale_items ' || id || ' has no product_id'
      FROM "sale_items" WHERE "product_id" IS NULL
    UNION ALL
    SELECT 'sale_items ' || id || ' quantity is ' || coalesce("quantity"::text, 'empty')
      FROM "sale_items" WHERE "quantity" IS NULL OR "quantity" <= 0
    UNION ALL
    SELECT 'sale_items ' || id || ' unit_price is ' || coalesce("unit_price"::text, 'empty')
      FROM "sale_items" WHERE "unit_price" IS NULL OR "unit_price" < 0
    UNION ALL
    SELECT 'sale_items ' || id || ' total_price is ' || coalesce("total_price"::text, 'empty')
      FROM "sale_items" WHERE "total_price" IS NULL OR "total_price" < 0
    UNION ALL
    SELECT 'purchases ' || id || ' total amount is ' || coalesce("total amount"::text, 'empty')
      FROM "purchases" WHERE "total amount" IS NULL OR "total amount" < 0
    UNION ALL
    SELECT 'sales ' || id || ' total_amount is ' || coalesce("total_amount"::text, 'empty')
      FROM "sales" WHERE "total_amount" IS NULL OR "total_amount" < 0
    UNION ALL
    SELECT 'product ' || id || ' cost_price is ' || "cost_price"
      FROM "product" WHERE "cost_price" < 0
    UNION ALL
    SELECT 'product ' || id || ' selling_price is ' || "selling_price"
      FROM "product" WHERE "selling_price" < 0
    UNION ALL
    SELECT 'Expense ' || id || ' amount is ' || "amount"
      FROM "Expense" WHERE "amount" <= 0
    UNION ALL
    SELECT 'Inventory ' || id || ' quantity is ' || "quantity"
      FROM "Inventory" WHERE "quantity" < 0
    UNION ALL
    SELECT 'inventory_movements ' || id || ' quantity is ' || "quantity"
      FROM "inventory_movements" WHERE "quantity" <= 0
  ) AS found;

  problems := nullif(concat_ws('; ', problems, nullif(ltrim(bad_dates, '; '), '')), '');

  IF problems IS NOT NULL THEN
    RAISE EXCEPTION 'Schema migration stopped, these rows break the new rules: %', problems;
  END IF;
END $$;

-- ---------------------------------------------------------------------
-- Duplicate category names: keep one, rename the others.
-- ---------------------------------------------------------------------
DO $$
DECLARE
  renamed TEXT;
BEGIN
  WITH ranked AS (
    SELECT c.id,
           row_number() OVER (
             PARTITION BY lower(btrim(c."name"))
             ORDER BY c."isActive" DESC,
                      (SELECT count(*) FROM "product" p WHERE p."category_id" = c.id) DESC,
                      c.id
           ) AS position
      FROM "categories" c
  ),
  changed AS (
    UPDATE "categories" c
       SET "name" = left(c."name", 220) || ' (duplicate #' || c.id || ')'
      FROM ranked r
     WHERE r.id = c.id AND r.position > 1
    RETURNING c.id, c."name"
  )
  SELECT string_agg(id || ' -> ' || quote_literal("name"), ', ' ORDER BY id)
    INTO renamed FROM changed;

  IF renamed IS NOT NULL THEN
    RAISE NOTICE 'Renamed duplicate categories: %', renamed;
  END IF;
END $$;

-- ---------------------------------------------------------------------
-- Names: tables, columns, sequences, keys, indexes.
-- ---------------------------------------------------------------------
ALTER TABLE "Inventory" RENAME TO "inventory";
ALTER SEQUENCE "Inventory_id_seq" RENAME TO "inventory_id_seq";
ALTER TABLE "inventory" RENAME CONSTRAINT "Inventory_pkey" TO "inventory_pkey";
ALTER TABLE "inventory" RENAME COLUMN "productId" TO "product_id";
ALTER TABLE "inventory" RENAME COLUMN "createdAt" TO "created_at";
ALTER TABLE "inventory" RENAME COLUMN "updatedAt" TO "updated_at";
ALTER INDEX "Inventory_productId_key" RENAME TO "inventory_product_id_key";
ALTER TABLE "inventory" RENAME CONSTRAINT "Inventory_productId_fkey" TO "inventory_product_id_fkey";

ALTER TABLE "Expense" RENAME TO "expenses";
ALTER SEQUENCE "Expense_id_seq" RENAME TO "expenses_id_seq";
ALTER TABLE "expenses" RENAME CONSTRAINT "Expense_pkey" TO "expenses_pkey";
ALTER TABLE "expenses" RENAME COLUMN "expenseDate" TO "expense_date";
ALTER TABLE "expenses" RENAME COLUMN "createdAt" TO "created_at";
ALTER TABLE "expenses" RENAME COLUMN "updatedAt" TO "updated_at";

ALTER TABLE "inventory_movements" RENAME COLUMN "productId" TO "product_id";
ALTER TABLE "inventory_movements" RENAME COLUMN "createdAt" TO "created_at";
ALTER TABLE "inventory_movements" RENAME COLUMN "userId" TO "user_id";
ALTER TABLE "inventory_movements" RENAME CONSTRAINT "inventory_movements_productId_fkey" TO "inventory_movements_product_id_fkey";
ALTER TABLE "inventory_movements" RENAME CONSTRAINT "inventory_movements_userId_fkey" TO "inventory_movements_user_id_fkey";
ALTER INDEX "inventory_movements_productId_idx" RENAME TO "inventory_movements_product_id_idx";
ALTER INDEX "inventory_movements_userId_idx" RENAME TO "inventory_movements_user_id_idx";

ALTER TABLE "refresh_tokens" RENAME COLUMN "userId" TO "user_id";
ALTER TABLE "refresh_tokens" RENAME COLUMN "tokenHash" TO "token_hash";
ALTER TABLE "refresh_tokens" RENAME COLUMN "familyId" TO "family_id";
ALTER TABLE "refresh_tokens" RENAME COLUMN "expiresAt" TO "expires_at";
ALTER TABLE "refresh_tokens" RENAME COLUMN "revokedAt" TO "revoked_at";
ALTER TABLE "refresh_tokens" RENAME COLUMN "createdAt" TO "created_at";
ALTER TABLE "refresh_tokens" RENAME CONSTRAINT "refresh_tokens_userId_fkey" TO "refresh_tokens_user_id_fkey";
ALTER INDEX "refresh_tokens_tokenHash_key" RENAME TO "refresh_tokens_token_hash_key";
ALTER INDEX "refresh_tokens_userId_idx" RENAME TO "refresh_tokens_user_id_idx";
ALTER INDEX "refresh_tokens_familyId_idx" RENAME TO "refresh_tokens_family_id_idx";

ALTER TABLE "users" RENAME COLUMN "isActive" TO "is_active";
ALTER TABLE "users" RENAME COLUMN "tokenVersion" TO "token_version";
ALTER TABLE "users" RENAME COLUMN "mustChangePassword" TO "must_change_password";
ALTER TABLE "users" RENAME CONSTRAINT "user_role_id_fkey" TO "users_role_id_fkey";

ALTER TABLE "categories" RENAME COLUMN "isActive" TO "is_active";

ALTER TABLE "product" RENAME COLUMN "isActive" TO "is_active";
ALTER INDEX "sku" RENAME TO "product_sku_key";

ALTER TABLE "purchases" RENAME COLUMN "total amount" TO "total_amount";
ALTER TABLE "purchases" RENAME COLUMN "purchase datee" TO "purchase_date";
ALTER TABLE "purchases" RENAME CONSTRAINT "purchase_supplier_id_fkey" TO "purchases_supplier_id_fkey";
ALTER TABLE "purchases" RENAME CONSTRAINT "purchase_user_id_fkey" TO "purchases_user_id_fkey";
ALTER INDEX "fki_purchase_supplier_id_fkey" RENAME TO "purchases_supplier_id_idx";
ALTER INDEX "fki_purchase_user_id_fkey" RENAME TO "purchases_user_id_idx";
-- An index on purchases.id only repeats the primary key.
DROP INDEX "fki_supplier_id";

ALTER TABLE "purchase_items" RENAME CONSTRAINT "purchase_item_purchase_id_fkey" TO "purchase_items_purchase_id_fkey";
ALTER INDEX "fki_purchase_item_purchase_id_fkey" RENAME TO "purchase_items_purchase_id_idx";
ALTER INDEX "fki_purchase_items_product_id_fkey" RENAME TO "purchase_items_product_id_idx";

ALTER INDEX "fki_sale_items_product_id_fkey" RENAME TO "sale_items_product_id_idx";
ALTER INDEX "fki_sale_items_sale_id_fkey" RENAME TO "sale_items_sale_id_idx";

ALTER INDEX "fki_u" RENAME TO "sales_user_id_idx";

-- ---------------------------------------------------------------------
-- Timestamps.
-- ---------------------------------------------------------------------
ALTER TABLE "suppliers"
  ALTER COLUMN "created_at" SET DATA TYPE TIMESTAMPTZ(6)
  USING nullif(btrim("created_at"), '')::timestamptz;

UPDATE "suppliers" s
   SET "created_at" = coalesce(
         (SELECT min(p."created_at") FROM "purchases" p WHERE p."supplier_id" = s.id),
         now())
 WHERE s."created_at" IS NULL;

ALTER TABLE "inventory_movements"
  ALTER COLUMN "created_at" SET DATA TYPE TIMESTAMPTZ(6)
  USING "created_at" AT TIME ZONE 'UTC';

UPDATE "categories" SET "created_at" = now() WHERE "created_at" IS NULL;
UPDATE "roles" SET "created_at" = now() WHERE "created_at" IS NULL;
UPDATE "users" SET "created_at" = now() WHERE "created_at" IS NULL;
UPDATE "users" SET "updated_at" = "created_at" WHERE "updated_at" IS NULL;
UPDATE "purchases" SET "created_at" = coalesce("purchase_date", now()) WHERE "created_at" IS NULL;
UPDATE "purchases" SET "purchase_date" = "created_at" WHERE "purchase_date" IS NULL;
UPDATE "sales" SET "created_at" = coalesce("sale_date", now()) WHERE "created_at" IS NULL;
UPDATE "sales" SET "sale_date" = "created_at" WHERE "sale_date" IS NULL;

-- ---------------------------------------------------------------------
-- Defaults and NOT NULL.
-- ---------------------------------------------------------------------
ALTER TABLE "categories"
  ALTER COLUMN "name" SET NOT NULL,
  ALTER COLUMN "created_at" SET DEFAULT CURRENT_TIMESTAMP,
  ALTER COLUMN "created_at" SET NOT NULL;

ALTER TABLE "product"
  ALTER COLUMN "name" SET NOT NULL;

ALTER TABLE "roles"
  ALTER COLUMN "name" SET NOT NULL,
  ALTER COLUMN "created_at" SET DEFAULT CURRENT_TIMESTAMP,
  ALTER COLUMN "created_at" SET NOT NULL;

ALTER TABLE "suppliers"
  ALTER COLUMN "name" SET NOT NULL,
  ALTER COLUMN "created_at" SET DEFAULT CURRENT_TIMESTAMP,
  ALTER COLUMN "created_at" SET NOT NULL;

ALTER TABLE "users"
  ALTER COLUMN "name" SET NOT NULL,
  ALTER COLUMN "created_at" SET DEFAULT CURRENT_TIMESTAMP,
  ALTER COLUMN "created_at" SET NOT NULL,
  ALTER COLUMN "updated_at" SET DEFAULT CURRENT_TIMESTAMP,
  ALTER COLUMN "updated_at" SET NOT NULL;

ALTER TABLE "purchases"
  ALTER COLUMN "total_amount" SET NOT NULL,
  ALTER COLUMN "purchase_date" SET DEFAULT CURRENT_TIMESTAMP,
  ALTER COLUMN "purchase_date" SET NOT NULL,
  ALTER COLUMN "created_at" SET DEFAULT CURRENT_TIMESTAMP,
  ALTER COLUMN "created_at" SET NOT NULL;

ALTER TABLE "sales"
  ALTER COLUMN "total_amount" SET NOT NULL,
  ALTER COLUMN "sale_date" SET DEFAULT CURRENT_TIMESTAMP,
  ALTER COLUMN "sale_date" SET NOT NULL,
  ALTER COLUMN "created_at" SET DEFAULT CURRENT_TIMESTAMP,
  ALTER COLUMN "created_at" SET NOT NULL;

ALTER TABLE "purchase_items"
  ALTER COLUMN "purchase_id" SET NOT NULL,
  ALTER COLUMN "product_id" SET NOT NULL,
  ALTER COLUMN "quantity" SET NOT NULL,
  ALTER COLUMN "unit_cost" SET NOT NULL,
  ALTER COLUMN "total_cost" SET NOT NULL;

ALTER TABLE "sale_items"
  ALTER COLUMN "sale_id" SET NOT NULL,
  ALTER COLUMN "product_id" SET NOT NULL,
  ALTER COLUMN "quantity" SET NOT NULL,
  ALTER COLUMN "unit_price" SET NOT NULL,
  ALTER COLUMN "total_price" SET NOT NULL;

-- ---------------------------------------------------------------------
-- UNIQUE.
-- ---------------------------------------------------------------------
CREATE UNIQUE INDEX "categories_name_key" ON "categories"("name");
CREATE UNIQUE INDEX "roles_name_key" ON "roles"("name");

-- ---------------------------------------------------------------------
-- CHECK constraints (Prisma cannot describe these; they live only here).
-- The API checks the same rules first and answers 400/409; these stop
-- anything that gets past it (another client, a race, a bug).
-- ---------------------------------------------------------------------
ALTER TABLE "purchase_items"
  ADD CONSTRAINT "purchase_items_quantity_check" CHECK ("quantity" > 0),
  ADD CONSTRAINT "purchase_items_unit_cost_check" CHECK ("unit_cost" >= 0),
  ADD CONSTRAINT "purchase_items_total_cost_check" CHECK ("total_cost" >= 0);

ALTER TABLE "sale_items"
  ADD CONSTRAINT "sale_items_quantity_check" CHECK ("quantity" > 0),
  ADD CONSTRAINT "sale_items_unit_price_check" CHECK ("unit_price" >= 0),
  ADD CONSTRAINT "sale_items_total_price_check" CHECK ("total_price" >= 0);

ALTER TABLE "inventory"
  ADD CONSTRAINT "inventory_quantity_check" CHECK ("quantity" >= 0);

ALTER TABLE "inventory_movements"
  ADD CONSTRAINT "inventory_movements_quantity_check" CHECK ("quantity" > 0);

ALTER TABLE "product"
  ADD CONSTRAINT "product_cost_price_check" CHECK ("cost_price" >= 0),
  ADD CONSTRAINT "product_selling_price_check" CHECK ("selling_price" >= 0);

ALTER TABLE "purchases"
  ADD CONSTRAINT "purchases_total_amount_check" CHECK ("total_amount" >= 0);

ALTER TABLE "sales"
  ADD CONSTRAINT "sales_total_amount_check" CHECK ("total_amount" >= 0);

ALTER TABLE "expenses"
  ADD CONSTRAINT "expenses_amount_check" CHECK ("amount" > 0);
