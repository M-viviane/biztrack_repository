-- Mistakes are corrected with a visible reversal, never by deleting rows.
--
-- 1. Sales and purchases get a status (COMPLETED / VOIDED) plus who voided
--    them, when and why. Existing rows become COMPLETED.
-- 2. Partial returns of a sale are stored in sale_returns /
--    sale_return_items, and each sale line counts how much came back.
--
-- Additions only: no column is renamed, retyped or dropped, and no existing
-- row is changed (the new columns have defaults or are nullable).
-- Money is DECIMAL(12,2) like every other money column
-- (docs/adr/0001-money-as-decimal.md).
--
-- The CHECK constraints at the end are not in schema.prisma (Prisma cannot
-- describe them), so `prisma migrate diff` will not show them. Keep them.

-- CreateEnum
CREATE TYPE "RecordStatus" AS ENUM ('COMPLETED', 'VOIDED');

-- AlterTable
ALTER TABLE "purchases" ADD COLUMN     "status" "RecordStatus" NOT NULL DEFAULT 'COMPLETED',
ADD COLUMN     "void_reason" VARCHAR(500),
ADD COLUMN     "voided_at" TIMESTAMPTZ(6),
ADD COLUMN     "voided_by" INTEGER;

-- AlterTable
ALTER TABLE "sales" ADD COLUMN     "status" "RecordStatus" NOT NULL DEFAULT 'COMPLETED',
ADD COLUMN     "void_reason" VARCHAR(500),
ADD COLUMN     "voided_at" TIMESTAMPTZ(6),
ADD COLUMN     "voided_by" INTEGER;

-- AlterTable
ALTER TABLE "sale_items" ADD COLUMN     "returned_quantity" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "sale_returns" (
    "id" SERIAL NOT NULL,
    "sale_id" INTEGER NOT NULL,
    "user_id" INTEGER NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "total_amount" DECIMAL(12,2) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sale_returns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sale_return_items" (
    "id" SERIAL NOT NULL,
    "return_id" INTEGER NOT NULL,
    "sale_item_id" INTEGER NOT NULL,
    "product_id" INTEGER NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unit_price" DECIMAL(12,2) NOT NULL,
    "total_price" DECIMAL(12,2) NOT NULL,

    CONSTRAINT "sale_return_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "purchases_status_idx" ON "purchases"("status");

-- CreateIndex
CREATE INDEX "sales_status_idx" ON "sales"("status");

-- CreateIndex
CREATE INDEX "sale_returns_sale_id_idx" ON "sale_returns"("sale_id");

-- CreateIndex
CREATE INDEX "sale_returns_user_id_idx" ON "sale_returns"("user_id");

-- CreateIndex
CREATE INDEX "sale_return_items_return_id_idx" ON "sale_return_items"("return_id");

-- CreateIndex
CREATE INDEX "sale_return_items_sale_item_id_idx" ON "sale_return_items"("sale_item_id");

-- CreateIndex
CREATE INDEX "sale_return_items_product_id_idx" ON "sale_return_items"("product_id");

-- AddForeignKey
ALTER TABLE "purchases" ADD CONSTRAINT "purchases_voided_by_fkey" FOREIGN KEY ("voided_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "sales" ADD CONSTRAINT "sales_voided_by_fkey" FOREIGN KEY ("voided_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "sale_returns" ADD CONSTRAINT "sale_returns_sale_id_fkey" FOREIGN KEY ("sale_id") REFERENCES "sales"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "sale_returns" ADD CONSTRAINT "sale_returns_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "sale_return_items" ADD CONSTRAINT "sale_return_items_return_id_fkey" FOREIGN KEY ("return_id") REFERENCES "sale_returns"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "sale_return_items" ADD CONSTRAINT "sale_return_items_sale_item_id_fkey" FOREIGN KEY ("sale_item_id") REFERENCES "sale_items"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "sale_return_items" ADD CONSTRAINT "sale_return_items_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "product"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- CHECK constraints (hand-written) -------------------------------------------

-- A COMPLETED record has no void details; a VOIDED one has all three, with a
-- reason that says something.
ALTER TABLE "sales" ADD CONSTRAINT "sales_void_details_check" CHECK (
  ("status" = 'COMPLETED' AND "voided_by" IS NULL AND "voided_at" IS NULL AND "void_reason" IS NULL)
  OR
  ("status" = 'VOIDED' AND "voided_by" IS NOT NULL AND "voided_at" IS NOT NULL AND length(btrim("void_reason")) > 0)
);

ALTER TABLE "purchases" ADD CONSTRAINT "purchases_void_details_check" CHECK (
  ("status" = 'COMPLETED' AND "voided_by" IS NULL AND "voided_at" IS NULL AND "void_reason" IS NULL)
  OR
  ("status" = 'VOIDED' AND "voided_by" IS NOT NULL AND "voided_at" IS NOT NULL AND length(btrim("void_reason")) > 0)
);

-- More units can never come back than were sold (quantity is NOT NULL).
ALTER TABLE "sale_items" ADD CONSTRAINT "sale_items_returned_quantity_check"
  CHECK ("returned_quantity" >= 0 AND "returned_quantity" <= "quantity");

-- A return says why and refunds a non-negative amount.
ALTER TABLE "sale_returns"
  ADD CONSTRAINT "sale_returns_reason_check" CHECK (length(btrim("reason")) > 0),
  ADD CONSTRAINT "sale_returns_total_amount_check" CHECK ("total_amount" >= 0);

-- A return line returns at least one unit, at a non-negative price.
ALTER TABLE "sale_return_items"
  ADD CONSTRAINT "sale_return_items_quantity_check" CHECK ("quantity" > 0),
  ADD CONSTRAINT "sale_return_items_unit_price_check" CHECK ("unit_price" >= 0),
  ADD CONSTRAINT "sale_return_items_total_price_check" CHECK ("total_price" >= 0);
