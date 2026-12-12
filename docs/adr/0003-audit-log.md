# ADR 0003: An append-only audit log, written in the same transaction

- **Status:** Accepted
- **Date:** 2026-12-12
- **Story:** As an owner, I want to see who changed what and when, so that I
  can investigate discrepancies.

## Context

Sales, purchases and stock movements already record **who made them**
(`user_id`, `voided_by`), but nothing recorded **what changed**. If a
product's price went from 10.00 to 12.00, or an expense was edited or
deleted, the old value was simply gone, and so was the name of whoever
changed it.

The owner needs to answer, for any record: who changed it, what it was
before, what it is now, and when. That record is evidence, so it must be
complete (a change cannot happen without it), trustworthy (nobody can
forge or erase it) and safe (it must not leak passwords or tokens).

## Decision

**One table, `audit_logs`** (migration `20261212100000_audit_logs`):
`actor_id`, `action` (CREATE, UPDATE, VOID, DELETE), `entity` (PRODUCT,
USER, SALE, SALE_RETURN, PURCHASE, EXPENSE, INVENTORY), `entity_id`,
`before` and `after` (JSONB), `ip`, `timestamp` (set by the database).

**One row per business action, in the same transaction.** Every service
that changes a product, user, sale, sale return, purchase, expense or stock
level calls `recordAudit(tx, …)` (`src/services/auditService.js`) with the
transaction client of the change itself. If the audit row cannot be
written, the change is rolled back. Stock movements made by a sale or
purchase are part of that sale's or purchase's row, not separate rows.

**What the rows hold.**

- CREATE: `before` is null, `after` is a snapshot of the new record.
- UPDATE: only the fields that really changed, e.g. a price change is
  `{ "selling_price": "10.00" } → { "selling_price": "12.00" }`. A price
  change is a PRODUCT UPDATE (no separate "price" entity), so one action is
  one row.
- VOID: the status and void details before and after, plus the stock put
  back or taken out.
- DELETE (expenses only, which are still deleted): `before` keeps the whole
  expense, `after` is null.
- Stock-in / stock-out: INVENTORY UPDATE with the quantity before and after
  and the movement.
- Money is stored as `"12.50"` strings (never floats), dates as ISO strings.

Snapshots are built from a fixed list of fields per record, and a second
filter removes `password`, `tokenVersion`, token and hash keys at any depth.
A forced password reset is recorded as `{ "passwordReset": true }`, never
the password.

**Exact "before" values.** An update locks the row (`SELECT … FOR UPDATE`,
`src/services/recordLocks.js`) before reading it, so nobody can change it
between that read and the write. Retire/restore and stock changes do not
need the extra read: their single conditional or atomic write already
proves the previous value.

**Who and from where.** The actor is always the logged-in user
(`req.user.id`); a user id in the body is never used, and a change without a
logged-in user is refused (401) before anything is written. The IP is
`req.ip`, which follows the app's `TRUST_PROXY` setting (never `true`), so a
client cannot fake it with `X-Forwarded-For`; anything that is not a valid
IP is stored as null.

**Append-only.** The API only reads the log: `GET /api/audit-logs`, ADMIN
only, with Zod-checked filters (actor, action, entity, entity id, date
range) and paging. Every write method on it answers 405. In the database, a
trigger refuses UPDATE, DELETE and TRUNCATE on `audit_logs`, and `actor_id`
is `ON DELETE RESTRICT`, so a user with history cannot be deleted (users are
only ever deactivated).

**Scope.** Categories, suppliers and authentication events (login, logout,
changing one's own password) are not audited in this version.

## Options considered

- **Write the audit row after the transaction, or from the controller.**
  Simpler, but a crash between the change and the audit row leaves a change
  with no record, which defeats the purpose. Rejected.
- **A database trigger on every table.** Complete even for raw SQL, but the
  database does not know the logged-in user or the IP, and the snapshots
  would include password hashes unless every trigger filtered them.
  Rejected; the append-only trigger is used only to protect the log itself.
- **Store full before/after rows on every update.** Easier to write, but a
  price change would be buried in a full product snapshot. Only changed
  fields are stored; CREATE and DELETE keep the full record.
- **`actor_id ON DELETE SET NULL`.** Would let users be deleted, but the log
  would lose who did what. RESTRICT keeps the history meaningful.
- **A separate `PRICE` entity.** Would make a product edit that changes the
  name and the price two rows. One PRODUCT UPDATE row with only the changed
  fields answers "who changed the price" with `entity=PRODUCT&entityId=…`.

## Consequences

- Every create, update, void and delete of the audited records costs one
  more INSERT, inside the transaction that already exists.
- A product update, expense update or delete, user change and purchase
  supplier change now runs in a transaction with a row lock.
- `test/auditLogs.test.js` lists every write route; adding a route that
  changes data without adding it there (or to the not-audited list, with a
  reason) makes the tests fail. Its fake database also refuses writes made
  outside the open transaction.
- Audit rows can never be removed, even by an admin. Correcting a wrong
  audit row is not possible by design; the next change is logged instead.
- The table grows forever. It is indexed by time, actor, entity + id and
  action; archiving old rows (e.g. to cold storage) would need a migration
  that drops the trigger for that operation.
