-- Indexes for paginated, filtered and sorted lists (GET /api/products,
-- /api/sales, /api/purchase, /api/expenses, /api/inventory/movements).
--
-- Every list query is inside one business (business_id = ...), so every
-- index starts with business_id, followed by the column the list filters
-- or sorts on. Nothing else changes: no data is touched.
--
-- Already covered, so no new index:
-- - product SKU: the unique (business_id, sku) index
-- - sales / purchases by business alone: (business_id, status)
--
-- The new (business_id, <column>) indexes also serve every query that only
-- filters by business, so the single-column business_id indexes of those
-- tables are now duplicates and are dropped (after the new ones exist).

-- Date ranges and date sorting
CREATE INDEX "sales_business_id_sale_date_idx" ON "sales"("business_id", "sale_date");
CREATE INDEX "purchases_business_id_purchase_date_idx" ON "purchases"("business_id", "purchase_date");
CREATE INDEX "expenses_business_id_expense_date_idx" ON "expenses"("business_id", "expense_date");
CREATE INDEX "inventory_movements_business_id_created_at_idx" ON "inventory_movements"("business_id", "created_at");

-- Products: sort by name, filter by category and by active status
CREATE INDEX "product_business_id_name_idx" ON "product"("business_id", "name");
CREATE INDEX "product_business_id_category_id_idx" ON "product"("business_id", "category_id");
CREATE INDEX "product_business_id_is_active_idx" ON "product"("business_id", "is_active");

-- Duplicates of the indexes above
DROP INDEX "expenses_business_id_idx";
DROP INDEX "inventory_movements_business_id_idx";
DROP INDEX "product_business_id_idx";
