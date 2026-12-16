# ADR 0005: Business data isolation with one shared database and `business_id`

- **Status:** Accepted
- **Date:** 2026-12-14
- **Story:** As a BizTrack customer, I want my business's data completely
  isolated from other businesses so that no one else can ever see it.

## Context

Until now BizTrack served one business: every product, sale, purchase,
expense and user lived in one set of tables with nothing saying whose it
was. To serve many businesses, each business must see and change only its
own data. A mistake here leaks one customer's sales, prices or staff to
another, so isolation must hold even when a developer forgets about it.

The two usual ways to isolate tenants in PostgreSQL:

| | **Shared database + `business_id` column** | **Database per tenant** |
|---|---|---|
| Isolation | Logical: every row carries its business; the app (and the database's foreign keys) keep queries inside it | Physical: each business has its own database |
| Risk of a leak | A query that forgets the filter. Removed by scoping every query automatically (below) and failing closed | A request connected to the wrong database |
| New business | One `INSERT` (`npm run business:create`) | Create a database, run every migration, add a connection |
| Migrations | Run once | Run on every tenant database; they can drift apart |
| Connections | One pool for everyone | A pool per tenant, or a connection router; limits are reached quickly |
| Cross-business reporting / backups / operations | One database | N databases |
| Cost for many small businesses | Low | High (each database has fixed overhead) |
| Per-tenant restore / data residency | Harder (filtered export) | Easy |
| Noisy neighbour | Possible (shared resources) | Contained |

BizTrack's customers are many small businesses with the same schema and
small data volumes, run by a small team with one Prisma schema and one CI
pipeline.

## Decision

**One shared PostgreSQL database. Every business-owned row has a
`business_id`, and every query is scoped to the business of the logged-in
user automatically.** No per-tenant databases or connections.

Database per tenant buys stronger physical separation, but costs a
migration run, a connection pool and operations work per business. That is
the wrong trade for many small tenants. The usual weakness of the shared
model (a forgotten `WHERE business_id = ...`) is removed by the layers
below, so no hand-written filter is needed for isolation to hold.

### 1. Schema

- New table `businesses` (`Business` model).
- `business_id NOT NULL`, indexed, with a foreign key to `businesses`, on
  every business-owned table: `categories`, `product`, `inventory`,
  `inventory_movements`, `suppliers`, `purchases`, `purchase_items`,
  `sales`, `sale_items`, `sale_returns`, `sale_return_items`, `expenses`,
  `users`, `audit_logs`.
- Global on purpose: `roles` (ADMIN/MANAGER/STAFF are the same everywhere),
  `refresh_tokens` (each belongs to a user, who belongs to a business) and
  `businesses`. A user's **email stays globally unique**, so login needs
  only email + password.
- Uniques that were global are now per business: `@@unique([businessId, sku])`
  on products and `@@unique([businessId, name])` on categories. Business A
  and B can both have SKU `PROD001`; a second `PROD001` in A is a database
  unique violation, answered `409 Conflict`.
- **Composite foreign keys.** Every link between business-owned rows
  (`product.category_id`, `sale_items.sale_id`, `inventory_movements.user_id`,
  ...) references `(id, business_id)` of the parent, with its own
  `business_id`. The database itself therefore refuses a row that points to
  another business's record, even through raw SQL or a bug.

### 2. Migration and existing data

`prisma/migrations/20261213100000_business_data_isolation` (forward-only;
no existing migration was changed):

- If the tables hold data, it creates one business, **"Default business"**,
  and gives every existing row to it (`ADD COLUMN ... NOT NULL DEFAULT <id>`,
  then `DROP DEFAULT`). No row is updated, so the audit-log trigger is not
  fired and no data is rewritten. Users without a role go to the same
  business and keep no role.
- On an empty database no business is created; the seed or
  `npm run business:create` makes the first one.
- It ends by checking every table: any row without a valid business stops
  the migration (and the whole transaction rolls back).
- `npm run tenancy:preflight` is a read-only report (counts only) to run
  against a database **before** migrating it. Staging and production are
  migrated only after that preflight, a backup and the owner's approval.

### 3. The business comes from the token, never from the request

- Login signs an access token with `sub`, `tokenVersion` and **`businessId`**
  taken from the user's row.
- `authMiddleware` verifies the token, loads the user (system mode, see
  below) and refuses with **401** unless the user is active, the token
  version matches and **`user.businessId` equals the token's `businessId`**.
  Tokens issued before this change have no `businessId`: 401, and a refresh
  (which reads the business from the user row) fixes it.
- It then runs the rest of the request inside
  `runWithBusiness(user.businessId, ...)` (`src/config/tenantContext.js`, an
  `AsyncLocalStorage` store created per request). There is no global
  "current business" variable, so concurrent requests cannot see each
  other's business.
- A `businessId` in the body, query, URL or headers is never read for
  scoping, and trying to write one that names another business is refused.

### 4. Every query is scoped automatically

`src/config/tenantExtension.js` is a Prisma Client extension
(`$allModels.$allOperations`) installed on the one shared client in
`src/config/prisma.js`. For the 14 business-owned models:

- `findUnique/findFirst/findMany/count/aggregate/groupBy/update/updateMany/delete/deleteMany`
  get `businessId = <current>` added to `where`. Another business's record
  is "not found": **404** (`P2025` on update/delete is also 404).
- `create/createMany` get `businessId` set; `upsert` is scoped in both
  `where` and `create`.
- Refused (throws): a query that names another business, an update that
  moves a record to another business, nested writes (which the extension
  cannot scope), unknown operations.
- **Fail closed:** with no business in context, every query on these models
  throws `TenantContextError`, answered `500 Something went wrong` with no
  details. Nothing ever runs unscoped by accident.
- Prisma queries are lazy (they start when awaited). `runWithBusiness` and
  `runAsSystem` start a query returned from their callback while the scope
  is still current, so `runAsSystem(reason, () => prisma.user.findUnique(...))`
  runs in that scope. A query only *created* inside a scope and started
  after it ended has no business and is refused.

**Raw SQL** is not seen by the extension. The only raw SQL is the row locks
in `src/services/recordLocks.js`, which add
`AND business_id = ${currentBusinessId()}` (that call itself fails closed).
`test/rawSqlScoped.test.js` fails the build if raw SQL without
`business_id` appears in `src/`.

**Included relations** (`include`/`select`) are not filtered by the
extension; they are safe because the composite foreign keys only allow links
inside one business.

**System mode** (`runAsSystem(reason, fn)`) is the only way around scoping,
and is used only where no business is known yet or work spans businesses on
purpose: finding a user by email at login, loading the session user in the
auth middleware, the seed, `business:create` and `check-seed`. Grep for
`runAsSystem` to review every use.

### 5. Row-Level Security: deferred

PostgreSQL RLS (`CREATE POLICY ... USING (business_id = current_setting(...))`)
would add a second, database-side guard. It is **not enabled now**: with a
connection pool, the business must be set per transaction
(`SET LOCAL`) on every query, which Prisma does not do natively, and
mistakes there fail open or break the pool. The extension plus composite
foreign keys plus the tests below give the required isolation. RLS remains
a future hardening step, added on top of (never instead of) this design.

## Verification

- `test/tenancy.db.test.js` (real PostgreSQL, through HTTP): two businesses.
  A's admin calls all 27 id routes with B's ids: every answer equals the
  answer for a missing id (404) and B's rows are unchanged. Also: body ids
  of B refused, `businessId` in body/query ignored, lists, audit log,
  reports and dashboard per business, SKU `SAM001` in both businesses and a
  409 for a second one in A, 300 interleaved requests, concurrent writes,
  forged/old/other-business tokens (401), missing context fails closed,
  composite foreign keys refuse cross-business links.
- `test/seed.db.test.js`: the seed per business, same demo SKUs in two
  businesses.
- Unit tests: `tenantContext`, `tenantExtension` (every operation),
  `rawSqlScoped`, `createBusiness`, sessions (token `businessId`).
- Real-database tests run only on a disposable database whose name matches
  `biztrack_<name>_test`, checked before connecting and again with
  `SELECT current_database()` (`scripts/testDatabaseGuard.js`,
  `npm run db:test-database`).

## Consequences

- Every new business-owned table must get `businessId`, an index,
  composite foreign keys and an entry in `TENANT_MODELS`
  (`test/rawSqlScoped.test.js` checks the schema).
- Code outside a request (jobs, scripts) must choose `runWithBusiness` or a
  reviewed `runAsSystem`; otherwise it fails closed.
- Nested writes on business-owned models are refused; write each row
  separately inside a transaction.
- A user belongs to exactly one business; an email can exist only once
  across all businesses.
- Per-business backup/restore needs a filtered export. Moving a very large
  customer to its own database later stays possible, because every row
  already carries its `business_id`.
