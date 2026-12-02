-- Record who moved the stock on every inventory movement.
--
-- Nullable: movements recorded before this migration have no known user.
-- The app always sets it from the logged-in user for new movements.
--
-- Only this change is included on purpose. `prisma migrate dev` also
-- proposed unrelated drift fixes (purchases.supplier_id/user_id NOT NULL,
-- users column types, index renames); those need their own reviewed
-- migration because existing purchases rows contain NULLs.

-- AlterTable
ALTER TABLE "inventory_movements" ADD COLUMN "userId" INTEGER;

-- CreateIndex
CREATE INDEX "inventory_movements_userId_idx" ON "inventory_movements"("userId");

-- AddForeignKey
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
