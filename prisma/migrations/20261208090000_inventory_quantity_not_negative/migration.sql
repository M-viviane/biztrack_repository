-- Stock can never go below 0: CHECK (quantity >= 0) on the inventory table.
--
-- This is the FINAL guard. The app already never oversells: it takes stock
-- with one atomic UPDATE ... WHERE quantity >= qty (src/services/stockService.js).
-- The CHECK stops anything that bypasses that (another client, a bug, a
-- manual query). The API answers 409 if it fires (errorHandler).
--
-- Written by hand, because Prisma's schema cannot describe CHECK constraints.
--
-- Works on either table name: "Inventory" (this branch) or inventory (after
-- the consistent-schema migration renames it), and skips adding the rule if
-- the table already has an equivalent CHECK (that migration adds
-- inventory_quantity_check). So the two can be merged in either order.
--
-- No data is changed. If some stock is already negative, the guard stops the
-- migration and lists the rows (Prisma P3018). Correct them by hand, then
--   npx prisma migrate resolve --rolled-back 20261208090000_inventory_quantity_not_negative
-- and run the migration again.
-- All or nothing: Postgres runs this file as one implicit transaction
-- (no BEGIN/COMMIT, so the guard's message reaches Prisma).

DO $$
DECLARE
  target REGCLASS := coalesce(
    to_regclass('public."Inventory"'),
    to_regclass('public.inventory')
  );
  problems TEXT;
BEGIN
  IF target IS NULL THEN
    RAISE EXCEPTION 'Inventory table not found';
  END IF;

  EXECUTE format(
    'SELECT string_agg(''product '' || %I || '' has '' || quantity, ''; '' ORDER BY id)
       FROM %s WHERE quantity < 0',
    CASE WHEN target::text = '"Inventory"' THEN 'productId' ELSE 'product_id' END,
    target
  ) INTO problems;

  IF problems IS NOT NULL THEN
    RAISE EXCEPTION 'Stock migration stopped, these products have negative stock: %', problems;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = target
       AND contype = 'c'
       AND pg_get_constraintdef(oid) ~ 'quantity\s*>=\s*0'
  ) THEN
    EXECUTE format(
      'ALTER TABLE %s ADD CONSTRAINT inventory_quantity_not_negative CHECK (quantity >= 0)',
      target
    );
  END IF;
END $$;
