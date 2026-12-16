-- Each sale line keeps the product's cost at the time of sale, so profit
-- reports stay right after a product's cost_price changes.
--
-- DECIMAL(12,2): the money type agreed in docs/adr/0001-money-as-decimal.md.
--
-- Existing lines stay NULL ("cost not known"). Their cost at the time of
-- sale was never recorded, and copying today's cost_price would store a
-- wrong number as if it were right. Reports count these lines separately.
-- Adding a nullable column changes no data and does not rewrite the table.

ALTER TABLE "sale_items" ADD COLUMN "unit_cost" DECIMAL(12,2);
