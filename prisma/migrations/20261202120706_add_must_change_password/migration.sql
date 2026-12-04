-- Admin-managed accounts: a password set by an admin (new account or
-- forced reset) must be changed by the user before they can do anything else.
--
-- Trimmed by hand to this change only. `prisma migrate dev` also proposed
-- unrelated drift fixes (purchases.supplier_id/user_id NOT NULL, users
-- column types, index renames). Those are NOT included: purchases has rows
-- with NULL in those columns, so that step would fail.

-- AlterTable: existing users chose their own password, so false.
ALTER TABLE "users" ADD COLUMN "mustChangePassword" BOOLEAN NOT NULL DEFAULT false;
