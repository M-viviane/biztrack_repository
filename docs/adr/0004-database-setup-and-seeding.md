# ADR 0004: One migration system, and a seed that is safe to run again

- **Status:** Accepted
- **Date:** 2026-12-12
- **Story:** As a developer, I want one reliable way to create a database
  from scratch so that onboarding and CI are repeatable.

## Context

A new developer, and CI, must be able to go from a fresh clone to a working
database with one command:

```bash
npm run db:migrate && npm run db:seed
```

Four things stood in the way:

1. **Two migration systems.** `prisma/migrations/` holds the 17 Prisma
   Migrate migrations the app is built on. A second, root-level
   `migrations/` folder held one migration for Prisma Next
   (`@prisma/orm-postgres` 8.0.0-rc), an early experiment. It created a
   `"Product"` table that does not match the real schema, and nothing in the
   app used it. With two folders, nobody could tell which one was real.
2. **No Prisma Client after a fresh install.** Prisma 7 no longer generates
   the client when packages are installed, and nothing in the project ran
   `prisma generate`. On a fresh clone `npm run db:seed` (and the app)
   failed with `Cannot find module '.prisma/client/default'`.
3. **No demo data**, so a new database showed empty screens.
4. **No CI check** that a database can be built from nothing: CI only ran
   the unit tests on a fake database.

## Decision

### Prisma Migrate is the only migration system

`prisma/migrations/` (Prisma Migrate) is the one source of database changes.
The root `migrations/` folder and the `@prisma/orm-postgres` dependency are
removed.

Before removing them, the development database was inspected read-only:

- there is **no** `"Product"` table (only the real `public.product`);
- a `prisma_contract` schema (`contract`, `ledger`, `marker`) records that
  the Prisma Next migration `20260925T1519_initial_product` ran once, on
  2026-09-25, four days before the first Prisma Migrate migration. The
  `"Product"` table it made was later dropped.

Deleting the files from git does not change any database. The leftover
`prisma_contract` schema is not used by the app or by Prisma Migrate and is
**left in place**: dropping it is a separate, deliberate step (after a
backup), not part of setting up a database.

Existing Prisma Migrate migrations are never edited, renamed or deleted.

### `npm run db:migrate` also generates the Prisma Client

| Script        | Runs                                         |
| ------------- | -------------------------------------------- |
| `db:migrate`  | `prisma migrate deploy && prisma generate`   |
| `db:generate` | `prisma generate`                            |
| `db:seed`     | `prisma db seed` (`node prisma/seed.js`)     |

`prisma migrate deploy` applies the migrations the database does not have
yet, in order, and creates the database if it does not exist. Generating
the client in the same command means the documented setup always leaves a
working client before seeding or starting the app.

We do **not** add a `postinstall` script. `prisma.config.ts` reads
`env("DATABASE_URL")`, which fails when the variable is missing, so a
`postinstall: prisma generate` would break `npm ci` in CI and `npm install`
for anyone who has not written `.env` yet.

### The seed is idempotent, locked and all-or-nothing

`prisma/seed.js`:

1. **Checks every setting first** (Zod), so a typo stops the seed before it
   writes anything.
2. Runs **one transaction** that starts with
   `pg_advisory_xact_lock(7310225001)`. A second seed started at the same
   moment waits for the first, then finds everything already there. The
   lock is released when the transaction ends, even if the process dies.
3. Creates only what is missing, and **never updates or deletes**:
   - roles by their unique `name`;
   - categories by their unique `name`;
   - suppliers by `name`. `suppliers.name` has no unique constraint and we
     do not add one (real shops may have two suppliers with the same name);
     the lock makes the look-up-then-create safe;
   - products by their unique `sku`.
4. If anything fails, the whole run is rolled back: no product without its
   stock, no stock without its movement.

Without the lock, four seeds started at once fail with
`Unique constraint failed on categories_name_key` (checked by removing it:
the real-database test fails).

### The first ADMIN comes from the environment

Unchanged from before: `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD` (12 to 72
characters) and optional `SEED_ADMIN_NAME`, validated with Zod. The password
is hashed with bcrypt (cost 12) and never printed. It is skipped when the
variables are not set, when any ADMIN already exists, or when the email
belongs to another user. No credentials are in the code. In CI the password
is generated for each run and masked in the logs.

### Demo data is opt-in and never in production

Only with `SEED_DEMO_DATA=true` (exactly; `false` or empty means off, any
other value stops the seed):

- 3 categories, 2 suppliers, 6 products with SKUs starting `DEMO-`;
- each product's opening stock: an `inventory` row plus one `IN` movement
  with reference `SEED:OPENING-STOCK` and no user.

Opening stock is created only in the same step as its product. A product
that already exists is skipped entirely, so running the seed again never
adds stock twice and never resets stock the shop has since sold.

No demo users are created. When `NODE_ENV=production` the seed skips demo
data even if `SEED_DEMO_DATA=true`, and says so; roles and the first admin
are still created.

### Seed rows get no audit-log rows

The audit log (ADR 0003) records what **people** did in the app, and every
row needs a real actor. Seeding is setup, not a business action, so it
writes no audit rows. The opening-stock movements have no `user_id` and a
`SEED:` reference, so they cannot be mistaken for a person's stock-in.

### CI builds a database from nothing on every pull request

A second CI job (`fresh-database`, Node 20, 22, 24) starts a throwaway
PostgreSQL 16 container and runs `npm ci` (without `DATABASE_URL`), lint,
`npm run db:migrate`, `npm run db:seed`, `npm run db:check-seed`, the seed
again, a diff of the two checks, and `npm test` including
`test/seed.db.test.js`. That test only runs against a database whose name
ends with `_test`.

## Consequences

- A fresh clone works with `npm ci`, then
  `npm run db:migrate && npm run db:seed`, then `npm start`.
- `npm start` on a machine that never ran `npm run db:migrate` (or
  `npm run db:generate`) still fails: the client is generated by the
  database setup step, not by install.
- Re-running the seed on an existing database (development, staging) is
  safe; with `SEED_DEMO_DATA=true` it adds the demo records that are
  missing. Leave `SEED_DEMO_DATA` unset on staging unless demo records are
  wanted there.
- If a demo record is renamed or its SKU changed, the next seed with
  `SEED_DEMO_DATA=true` creates the original again. That is expected: the
  seed only knows names and SKUs.
- The `prisma_contract` schema stays in the development database until
  someone removes it on purpose.
