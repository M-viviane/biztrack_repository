-- Money is stored exactly with two decimal places: every money column
-- becomes DECIMAL(12,2) (up to 9,999,999,999.99).
-- See docs/adr/0001-money-as-decimal.md.
--
-- Written by hand (not `prisma migrate dev`), so it contains only this
-- change and none of the unrelated drift Prisma proposes for this database.
--
-- No data is lost:
-- - INTEGER and DECIMAL(255,0) values are whole numbers; 1500 becomes 1500.00.
-- - The guard below stops the migration, and changes nothing, if any value
--   would not fit DECIMAL(12,2) or has more than 2 decimals (only possible
--   in "Expense".amount, which had no fixed scale). Postgres would otherwise
--   round such a value silently. Fix those rows by hand, then run it again.
-- All or nothing: Prisma sends this file to Postgres as one script, which
-- Postgres runs as a single implicit transaction. There is deliberately no
-- BEGIN/COMMIT: with them, a stopped migration leaves the session in an
-- aborted transaction and Prisma shows "current transaction is aborted"
-- instead of the message below.

DO $$
DECLARE
  problems TEXT;
BEGIN
  SELECT string_agg(problem, '; ') INTO problems FROM (
    SELECT 'sale_items ' || id || ' unit_price' AS problem
      FROM "sale_items" WHERE abs("unit_price") > 9999999999.99
    UNION ALL
    SELECT 'sale_items ' || id || ' total_price'
      FROM "sale_items" WHERE abs("total_price") > 9999999999.99
    UNION ALL
    SELECT 'sales ' || id || ' total_amount'
      FROM "sales" WHERE abs("total_amount") > 9999999999.99
    UNION ALL
    SELECT 'purchase_items ' || id || ' unit_cost'
      FROM "purchase_items" WHERE abs("unit_cost") > 9999999999.99
    UNION ALL
    SELECT 'purchase_items ' || id || ' total_cost'
      FROM "purchase_items" WHERE abs("total_cost") > 9999999999.99
    UNION ALL
    SELECT 'Expense ' || id || ' amount'
      FROM "Expense"
      WHERE abs("amount") > 9999999999.99 OR "amount" <> round("amount", 2)
  ) AS found;

  IF problems IS NOT NULL THEN
    RAISE EXCEPTION 'Money migration stopped, these values would not fit DECIMAL(12,2) exactly: %', problems;
  END IF;
END $$;

-- AlterTable: product prices (were whole-number INTEGER)
ALTER TABLE "product"
  ALTER COLUMN "cost_price" SET DATA TYPE DECIMAL(12,2),
  ALTER COLUMN "selling_price" SET DATA TYPE DECIMAL(12,2);

-- AlterTable: purchase total (was INTEGER)
ALTER TABLE "purchases"
  ALTER COLUMN "total amount" SET DATA TYPE DECIMAL(12,2);

-- AlterTable: purchase lines (were DECIMAL(255,0), no decimals allowed)
ALTER TABLE "purchase_items"
  ALTER COLUMN "unit_cost" SET DATA TYPE DECIMAL(12,2),
  ALTER COLUMN "total_cost" SET DATA TYPE DECIMAL(12,2);

-- AlterTable: sale total (was DECIMAL(255,0))
ALTER TABLE "sales"
  ALTER COLUMN "total_amount" SET DATA TYPE DECIMAL(12,2);

-- AlterTable: sale lines (were DECIMAL(255,0))
ALTER TABLE "sale_items"
  ALTER COLUMN "unit_price" SET DATA TYPE DECIMAL(12,2),
  ALTER COLUMN "total_price" SET DATA TYPE DECIMAL(12,2);

-- AlterTable: expense amount (was DECIMAL with no fixed scale)
ALTER TABLE "Expense"
  ALTER COLUMN "amount" SET DATA TYPE DECIMAL(12,2);
