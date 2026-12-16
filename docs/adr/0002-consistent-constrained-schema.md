# ADR 0002: A consistent, constrained database schema

- **Status:** Accepted
- **Date:** 2026-12-07
- **Story:** As a developer, I want a consistent, constrained schema so that
  bad data cannot be stored and the code is easy to read.

## Context

The schema had grown without one set of conventions:

- **Names were mixed.** Models were `categories`, `purchase_items`,
  `Inventory`, `InventoryMovement`. Tables were `"Inventory"` and `"Expense"`
  next to `sale_items`. Columns were `isActive` next to `created_at`, and two
  had typos and spaces: `"purchase datee"` and `"total amount"`.
- **Almost nothing was required.** Names, the line items' `purchase_id`,
  `sale_id`, `product_id` and `quantity` could all be `NULL`. A sale line
  with no product, or a product with no name, could be stored.
- **Only the API checked the rules.** Nothing in the database stopped a
  negative stock level, a quantity of 0 or a negative price. Two sales of
  the last item at the same moment could both pass the stock check and
  leave the stock at -1.
- **Dates were inconsistent.** `suppliers.created_at` was text (and always
  empty), `inventory_movements.createdAt` had no time zone, and most
  `created_at` columns had no default, so each service set them by hand.
- **Duplicate category names** existed (`shoes` three times on dev).
- **`schema.prisma` had drifted from the database.** It said
  `purchases.supplier_id` was required, but the column allowed `NULL`
  (7 purchases on dev have no supplier or user). It also named indexes and
  types that did not exist.

## Decision

**Naming.** Models are PascalCase (`Category`, `PurchaseItem`). Tables and
columns are snake_case (`categories`, `purchase_items`, `is_active`), mapped
with `@@map` and `@map`. Prisma field names and relation names stay as they
were (`isActive`, `purchase_items`, `suppliers`), because they are the keys
in API responses. Renaming them would break every client for no gain to the
database. Index and constraint names follow Prisma's defaults.

**Typos.** `"purchase datee"` becomes `purchase_date` and `"total amount"`
becomes `total_amount`. The field `purchase_datee` is renamed too, so the
API now returns `purchase_date` (a breaking change; see Consequences).

**NOT NULL.** These must always be present:

- every `name` (categories, products, suppliers, roles, users)
- line items: `purchase_id` / `sale_id`, `product_id`, `quantity`, and the
  line money (`unit_cost`, `total_cost`, `unit_price`, `total_price`)
- header money and dates: `total_amount`, `purchase_date`, `sale_date`
- every `created_at`, and `users.updated_at`

`purchases.supplier_id`, `purchases.user_id` and `sales.user_id` stay
nullable. Existing rows have no value, and none can be invented. New
records always get one: the API requires a supplier, and the user comes from
the login token.

**Dates.** Every timestamp is `TIMESTAMPTZ(6)`, and every `created_at`
defaults to `now()`. Services no longer set `created_at`, `sale_date` or
`purchase_date` themselves. `updatedAt` / `updated_at` use `@updatedAt`, so
Prisma sets them on every update.

**UNIQUE.** `categories.name` (active and retired) and `roles.name`. The
category service first checks the name ignoring case (`Drinks` = `drinks`)
and answers 409 with a clear message. The unique index stops any duplicate
that races past that check (P2002 → 409).

**CHECK constraints** (only in the migration, because Prisma's schema
language cannot describe them):

| Constraint                                                   | Rule   |
| ------------------------------------------------------------ | ------ |
| `purchase_items_quantity_check`, `sale_items_quantity_check` | `> 0`  |
| `inventory_quantity_check`                                   | `>= 0` |
| `inventory_movements_quantity_check`                         | `> 0`  |
| every money column (products, lines, totals)                 | `>= 0` |
| `expenses_amount_check`                                      | `> 0`  |

Zod already checks the same rules, so a normal request never reaches them.
If one fires (a race, another client, a bug), `errorHandler` turns Prisma's
`P2039` / Postgres `23514` into **409 `CONFLICT`** with a plain message,
for example `Insufficient stock: stock cannot go below 0`. Prisma's
message, which names tables, is never sent.

**The migration** (`20261207120000_consistent_schema`) is written by hand.
`prisma migrate dev` would drop and re-create renamed columns and lose their
data. It is all or nothing (one implicit transaction):

1. A guard lists every row that would break a new rule and stops before
   changing anything (Prisma `P3018`).
2. Duplicate category names are not a reason to stop: one keeps the name
   (the active one, then the one with most products, then the oldest), and
   the others become `<name> (duplicate #<id>)`. No row is deleted and
   products keep their category.
3. Renames, type changes, back-fills of empty dates, NOT NULL, UNIQUE,
   CHECK.

After it runs, `prisma migrate diff` from the database to `schema.prisma`
is empty, so the drift is gone too.

## Options considered

- **Rename the Prisma fields too (`costPrice`, `isActive` → API keys).**
  More "consistent" JavaScript, but it changes almost every key in every
  response. Rejected: the ticket is about the schema, not the API contract.
- **Let `prisma migrate dev` write the migration.** Rejected: it drops and
  re-adds renamed columns, which loses the data.
- **Stop the migration on duplicate category names.** Safe, but every
  environment with duplicates (dev has three) would need manual SQL before
  it could deploy. Renaming the extras is lossless and visible to admins.
- **Case-insensitive unique index (`lower(name)`).** Prisma cannot describe
  an expression index, so `migrate dev` would keep trying to change it.
  The service checks case instead, and the plain unique index is the
  backstop.
- **Make `purchases.supplier_id` / `user_id` NOT NULL.** Impossible without
  inventing data for old purchases. A `NOT VALID` CHECK would also block
  editing those old purchases. Left as a data clean-up for the business.

## Consequences

- **Breaking API change:** purchases return `purchase_date` instead of
  `purchase_datee`. Every other key is unchanged.
- Suppliers now return `created_at` as a timestamp (it was always `null`).
  Existing suppliers got the date of their first purchase, or the migration
  time if they had none.
- Code uses the new model names: `prisma.category`, `prisma.purchase`,
  `prisma.purchaseItem`, `prisma.sale`, `prisma.saleItem`,
  `prisma.supplier`, `prisma.role`, `prisma.user`.
- Some categories on existing databases are renamed `… (duplicate #id)`.
  An admin can rename them. Retired categories keep their name, so it
  cannot be reused (409 says so).
- A new CHECK rule means adding it to the guard, to `CHECK_MESSAGES` in
  `errorHandler`, and to `test/schema.test.js`.
- Follow-ups: decide what to do with old purchases and sales that have no
  supplier or user. `product`, `purchase_items` and `sale_items` have no
  `created_at` column; adding one is a separate change.
