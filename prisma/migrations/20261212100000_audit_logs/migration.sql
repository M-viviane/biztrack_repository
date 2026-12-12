-- Audit log: who changed what, and when.
--
-- One row per business action, written in the same transaction as the
-- change itself (src/services/auditService.js). before/after are JSONB
-- snapshots of the fields involved; they never contain passwords, hashes
-- or tokens.
--
-- Additions only: a new table, two enums and a trigger. No existing table,
-- column or row is changed.
--
-- The trigger at the end is not in schema.prisma (Prisma cannot describe
-- triggers), so `prisma migrate diff` will not show it. Keep it.

-- CreateEnum
CREATE TYPE "AuditAction" AS ENUM ('CREATE', 'UPDATE', 'VOID', 'DELETE');

-- CreateEnum
CREATE TYPE "AuditEntity" AS ENUM ('PRODUCT', 'USER', 'SALE', 'SALE_RETURN', 'PURCHASE', 'EXPENSE', 'INVENTORY');

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" SERIAL NOT NULL,
    "actor_id" INTEGER NOT NULL,
    "action" "AuditAction" NOT NULL,
    "entity" "AuditEntity" NOT NULL,
    "entity_id" INTEGER NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "ip" VARCHAR(45),
    "timestamp" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "audit_logs_timestamp_idx" ON "audit_logs"("timestamp");

-- CreateIndex
CREATE INDEX "audit_logs_actor_id_timestamp_idx" ON "audit_logs"("actor_id", "timestamp");

-- CreateIndex
CREATE INDEX "audit_logs_entity_entity_id_timestamp_idx" ON "audit_logs"("entity", "entity_id", "timestamp");

-- CreateIndex
CREATE INDEX "audit_logs_action_timestamp_idx" ON "audit_logs"("action", "timestamp");

-- AddForeignKey
-- RESTRICT: a user with audit history cannot be deleted, so the history
-- can never disappear through a cascade.
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- Append-only (hand-written) -------------------------------------------------
-- Audit rows are evidence: once written they can never be changed or
-- removed, not even with SQL that bypasses the API. INSERT is allowed;
-- UPDATE, DELETE and TRUNCATE raise an error.
CREATE FUNCTION "audit_logs_reject_change"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "audit_logs_no_update_delete"
  BEFORE UPDATE OR DELETE ON "audit_logs"
  FOR EACH ROW EXECUTE FUNCTION "audit_logs_reject_change"();

CREATE TRIGGER "audit_logs_no_truncate"
  BEFORE TRUNCATE ON "audit_logs"
  FOR EACH STATEMENT EXECUTE FUNCTION "audit_logs_reject_change"();
