-- Business data isolation (docs/adr/0005-business-data-isolation.md).
--
-- 1. A businesses table.
-- 2. business_id on every table that holds a business's data.
--    Existing rows (if any) all go to ONE business, "Default business":
--    the app had no notion of separate shops, so everything that exists
--    belonged to the one shop that used it (confirmed for development;
--    staging and production need their own preflight and sign-off before
--    this runs there: README "Before migrating staging or production").
--    The column is added WITH a default, so PostgreSQL fills existing rows
--    without any UPDATE: the append-only audit_logs trigger never fires and
--    stays on. The default is dropped right after, so new rows must always
--    name their business. On an empty database no business is created.
-- 3. SKU and category name become unique per business.
-- 4. Every link between two business tables becomes a composite foreign key
--    (child_id, business_id) -> parent (id, business_id): the database itself
--    refuses a row of one business pointing at another business's row.
--
-- Nothing is deleted or renumbered; every id and every link is kept.
-- The whole file runs in one transaction: it applies completely or not at all.

-- 1. Businesses ---------------------------------------------------------------
CREATE TABLE "businesses" (
    "id" SERIAL NOT NULL,
    "name" VARCHAR(255) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "businesses_pkey" PRIMARY KEY ("id")
);

-- 2. business_id, with the backfill -------------------------------------------
DO $$
DECLARE
  owned_tables text[] := ARRAY[
    'users', 'categories', 'suppliers', 'product', 'inventory',
    'inventory_movements', 'purchases', 'purchase_items', 'sales',
    'sale_items', 'sale_returns', 'sale_return_items', 'expenses',
    'audit_logs'
  ];
  t text;
  has_rows boolean;
  any_rows boolean := false;
  default_business integer;
BEGIN
  FOREACH t IN ARRAY owned_tables LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I)', t) INTO has_rows;
    any_rows := any_rows OR has_rows;
  END LOOP;

  IF any_rows THEN
    INSERT INTO "businesses" ("name") VALUES ('Default business')
      RETURNING "id" INTO default_business;
    RAISE NOTICE 'Existing data found: every row now belongs to business % ("Default business")', default_business;
  END IF;

  FOREACH t IN ARRAY owned_tables LOOP
    IF default_business IS NULL THEN
      -- Every owned table is empty, so NOT NULL needs no value.
      EXECUTE format('ALTER TABLE %I ADD COLUMN "business_id" INTEGER NOT NULL', t);
    ELSE
      EXECUTE format(
        'ALTER TABLE %I ADD COLUMN "business_id" INTEGER NOT NULL DEFAULT %s',
        t, default_business
      );
      EXECUTE format('ALTER TABLE %I ALTER COLUMN "business_id" DROP DEFAULT', t);
    END IF;
  END LOOP;

  -- Stop rather than guess if anything did not get its business.
  FOREACH t IN ARRAY owned_tables LOOP
    EXECUTE format(
      'SELECT EXISTS (SELECT 1 FROM %I x WHERE NOT EXISTS (SELECT 1 FROM "businesses" b WHERE b."id" = x."business_id"))',
      t
    ) INTO has_rows;
    IF has_rows THEN
      RAISE EXCEPTION 'Business migration stopped: rows of % have no valid business', t;
    END IF;
  END LOOP;
END $$;

-- 3 and 4. Old single-column foreign keys and global uniques go -------------
ALTER TABLE "audit_logs" DROP CONSTRAINT "audit_logs_actor_id_fkey";
ALTER TABLE "inventory" DROP CONSTRAINT "inventory_product_id_fkey";
ALTER TABLE "inventory_movements" DROP CONSTRAINT "inventory_movements_product_id_fkey";
ALTER TABLE "inventory_movements" DROP CONSTRAINT "inventory_movements_user_id_fkey";
ALTER TABLE "product" DROP CONSTRAINT "product_category_id_fkey";
ALTER TABLE "purchase_items" DROP CONSTRAINT "purchase_items_product_id_fkey";
ALTER TABLE "purchase_items" DROP CONSTRAINT "purchase_items_purchase_id_fkey";
ALTER TABLE "purchases" DROP CONSTRAINT "purchases_supplier_id_fkey";
ALTER TABLE "purchases" DROP CONSTRAINT "purchases_user_id_fkey";
ALTER TABLE "purchases" DROP CONSTRAINT "purchases_voided_by_fkey";
ALTER TABLE "sale_items" DROP CONSTRAINT "sale_items_product_id_fkey";
ALTER TABLE "sale_items" DROP CONSTRAINT "sale_items_sale_id_fkey";
ALTER TABLE "sale_return_items" DROP CONSTRAINT "sale_return_items_product_id_fkey";
ALTER TABLE "sale_return_items" DROP CONSTRAINT "sale_return_items_return_id_fkey";
ALTER TABLE "sale_return_items" DROP CONSTRAINT "sale_return_items_sale_item_id_fkey";
ALTER TABLE "sale_returns" DROP CONSTRAINT "sale_returns_sale_id_fkey";
ALTER TABLE "sale_returns" DROP CONSTRAINT "sale_returns_user_id_fkey";
ALTER TABLE "sales" DROP CONSTRAINT "sales_user_id_fkey";
ALTER TABLE "sales" DROP CONSTRAINT "sales_voided_by_fkey";

DROP INDEX "categories_name_key";
DROP INDEX "product_sku_key";

-- Indexes: business_id everywhere, the per-business uniques, and the
-- (id, business_id) pairs the composite foreign keys point at ---------------
CREATE INDEX "audit_logs_business_id_timestamp_idx" ON "audit_logs"("business_id", "timestamp");
CREATE INDEX "categories_business_id_idx" ON "categories"("business_id");
CREATE UNIQUE INDEX "categories_business_id_name_key" ON "categories"("business_id", "name");
CREATE UNIQUE INDEX "categories_id_business_id_key" ON "categories"("id", "business_id");
CREATE INDEX "expenses_business_id_idx" ON "expenses"("business_id");
CREATE INDEX "inventory_business_id_idx" ON "inventory"("business_id");
CREATE UNIQUE INDEX "inventory_product_id_business_id_key" ON "inventory"("product_id", "business_id");
CREATE INDEX "inventory_movements_business_id_idx" ON "inventory_movements"("business_id");
CREATE INDEX "product_business_id_idx" ON "product"("business_id");
CREATE UNIQUE INDEX "product_business_id_sku_key" ON "product"("business_id", "sku");
CREATE UNIQUE INDEX "product_id_business_id_key" ON "product"("id", "business_id");
CREATE INDEX "purchase_items_business_id_idx" ON "purchase_items"("business_id");
CREATE INDEX "purchases_business_id_status_idx" ON "purchases"("business_id", "status");
CREATE UNIQUE INDEX "purchases_id_business_id_key" ON "purchases"("id", "business_id");
CREATE INDEX "sale_items_business_id_idx" ON "sale_items"("business_id");
CREATE UNIQUE INDEX "sale_items_id_business_id_key" ON "sale_items"("id", "business_id");
CREATE INDEX "sale_return_items_business_id_idx" ON "sale_return_items"("business_id");
CREATE INDEX "sale_returns_business_id_idx" ON "sale_returns"("business_id");
CREATE UNIQUE INDEX "sale_returns_id_business_id_key" ON "sale_returns"("id", "business_id");
CREATE INDEX "sales_business_id_status_idx" ON "sales"("business_id", "status");
CREATE UNIQUE INDEX "sales_id_business_id_key" ON "sales"("id", "business_id");
CREATE INDEX "suppliers_business_id_idx" ON "suppliers"("business_id");
CREATE UNIQUE INDEX "suppliers_id_business_id_key" ON "suppliers"("id", "business_id");
CREATE INDEX "users_business_id_idx" ON "users"("business_id");
CREATE UNIQUE INDEX "users_id_business_id_key" ON "users"("id", "business_id");

-- Foreign keys: each owned table -> businesses (RESTRICT: a business with data
-- cannot be deleted), and every link inside a business is composite --------
ALTER TABLE "categories" ADD CONSTRAINT "categories_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "product" ADD CONSTRAINT "product_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "product" ADD CONSTRAINT "product_category_id_business_id_fkey" FOREIGN KEY ("category_id", "business_id") REFERENCES "categories"("id", "business_id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "purchase_items" ADD CONSTRAINT "purchase_items_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "purchase_items" ADD CONSTRAINT "purchase_items_purchase_id_business_id_fkey" FOREIGN KEY ("purchase_id", "business_id") REFERENCES "purchases"("id", "business_id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "purchase_items" ADD CONSTRAINT "purchase_items_product_id_business_id_fkey" FOREIGN KEY ("product_id", "business_id") REFERENCES "product"("id", "business_id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "purchases" ADD CONSTRAINT "purchases_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "purchases" ADD CONSTRAINT "purchases_supplier_id_business_id_fkey" FOREIGN KEY ("supplier_id", "business_id") REFERENCES "suppliers"("id", "business_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "purchases" ADD CONSTRAINT "purchases_user_id_business_id_fkey" FOREIGN KEY ("user_id", "business_id") REFERENCES "users"("id", "business_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "purchases" ADD CONSTRAINT "purchases_voided_by_business_id_fkey" FOREIGN KEY ("voided_by", "business_id") REFERENCES "users"("id", "business_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "sale_items" ADD CONSTRAINT "sale_items_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "sale_items" ADD CONSTRAINT "sale_items_product_id_business_id_fkey" FOREIGN KEY ("product_id", "business_id") REFERENCES "product"("id", "business_id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "sale_items" ADD CONSTRAINT "sale_items_sale_id_business_id_fkey" FOREIGN KEY ("sale_id", "business_id") REFERENCES "sales"("id", "business_id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "sales" ADD CONSTRAINT "sales_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "sales" ADD CONSTRAINT "sales_user_id_business_id_fkey" FOREIGN KEY ("user_id", "business_id") REFERENCES "users"("id", "business_id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "sales" ADD CONSTRAINT "sales_voided_by_business_id_fkey" FOREIGN KEY ("voided_by", "business_id") REFERENCES "users"("id", "business_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "sale_returns" ADD CONSTRAINT "sale_returns_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "sale_returns" ADD CONSTRAINT "sale_returns_sale_id_business_id_fkey" FOREIGN KEY ("sale_id", "business_id") REFERENCES "sales"("id", "business_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "sale_returns" ADD CONSTRAINT "sale_returns_user_id_business_id_fkey" FOREIGN KEY ("user_id", "business_id") REFERENCES "users"("id", "business_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "sale_return_items" ADD CONSTRAINT "sale_return_items_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "sale_return_items" ADD CONSTRAINT "sale_return_items_return_id_business_id_fkey" FOREIGN KEY ("return_id", "business_id") REFERENCES "sale_returns"("id", "business_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "sale_return_items" ADD CONSTRAINT "sale_return_items_sale_item_id_business_id_fkey" FOREIGN KEY ("sale_item_id", "business_id") REFERENCES "sale_items"("id", "business_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "sale_return_items" ADD CONSTRAINT "sale_return_items_product_id_business_id_fkey" FOREIGN KEY ("product_id", "business_id") REFERENCES "product"("id", "business_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "suppliers" ADD CONSTRAINT "suppliers_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "users" ADD CONSTRAINT "users_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_id_business_id_fkey" FOREIGN KEY ("actor_id", "business_id") REFERENCES "users"("id", "business_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "inventory" ADD CONSTRAINT "inventory_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "inventory" ADD CONSTRAINT "inventory_product_id_business_id_fkey" FOREIGN KEY ("product_id", "business_id") REFERENCES "product"("id", "business_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_product_id_business_id_fkey" FOREIGN KEY ("product_id", "business_id") REFERENCES "product"("id", "business_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_user_id_business_id_fkey" FOREIGN KEY ("user_id", "business_id") REFERENCES "users"("id", "business_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
