# BizTrack API

BizTrack is a REST API for small business. It tracks **products, stock, suppliers,
purchases, sales and expenses**, and gives managers **reports and a dashboard**.

Every business endpoint needs a login, and what you can do depends on your
role: **ADMIN**, **MANAGER** or **STAFF**.

## Tech stack

| Part         | Tool                                                |
| ------------ | --------------------------------------------------- |
| Runtime      | Node.js (`^20.19.0`, `^22.13.0` or `>=24`)          |
| Web server   | Express 5                                           |
| Database     | PostgreSQL, through Prisma 7 (`@prisma/adapter-pg`) |
| Login        | JSON Web Tokens (JWT), passwords hashed with bcrypt |
| Config check | Zod (the app refuses to start with bad config)      |
| Tests        | Node's built-in test runner (`node --test`)         |
| Code quality | ESLint, Prettier, Husky + lint-staged               |

## Getting started

### 1. What you need

- Node.js 20.19+, 22.13+ or 24+ (check with `node -v`)
- A PostgreSQL database you can connect to

### 2. Install

```bash
git clone https://github.com/M-viviane/biztrack_repository.git
cd biztrack_repository
npm ci
```

`npm ci` installs exactly what `package-lock.json` lists and needs no `.env`
or database. It does **not** generate the Prisma Client (the code that talks
to the database); `npm run db:migrate` does that in step 4.

`npm install` also switches on the git commit hook (see [Code quality](#code-quality)).

### 3. Configure

Copy the example file and fill in real values:

```bash
cp .env.example .env
```

| Variable       | Required                   | What it is                                                              |
| -------------- | -------------------------- | ----------------------------------------------------------------------- |
| `DATABASE_URL` | Yes                        | PostgreSQL connection string, `postgresql://USER:PASSWORD@HOST:5432/DB` |
| `JWT_SECRET`   | Yes                        | Secret used to sign login tokens. **At least 32 characters.**           |
| `PORT`         | No (default `5000`)        | Port the API listens on                                                 |
| `NODE_ENV`     | No (default `development`) | `development`, `test` or `production`                                   |
| `CORS_ORIGINS` | In production              | Websites allowed to call the API, comma-separated full URLs             |

Make a strong `JWT_SECRET` with:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

The app checks these values when it starts. If one is missing or wrong, it
prints what is wrong and stops, for example:

```
Invalid configuration, the app will not start:
  - JWT_SECRET: JWT_SECRET must be at least 32 characters
```

> Never commit `.env`. It is in `.gitignore`; only `.env.example` is shared.

To have the seed create the first admin and (optionally) demo data in step 4,
also set these in `.env` now:

| Variable              | Required | What it is                                                         |
| --------------------- | -------- | ------------------------------------------------------------------ |
| `SEED_ADMIN_EMAIL`    | For the first admin | The owner's email                                       |
| `SEED_ADMIN_PASSWORD` | For the first admin | Their password, **at least 12 characters**              |
| `SEED_ADMIN_NAME`     | No (default `Owner`) | The owner's name                                       |
| `SEED_DEMO_DATA`      | No (default off) | `true` adds demo categories, suppliers, products and stock |

See [step 6](#6-create-the-first-admin) and [Demo data](#demo-data-optional).

### 4. Set up the database

One command builds a database from nothing (it is also what CI runs):

```bash
npm run db:migrate && npm run db:seed
```

- `npm run db:migrate` applies every migration in `prisma/migrations/` that
  the database does not have yet (`prisma migrate deploy`; it also creates
  the database if it does not exist), then generates the Prisma Client
  (`prisma generate`). On an up-to-date database it changes nothing.
- `npm run db:seed` adds the ADMIN, MANAGER and STAFF roles, the first
  admin (from the `SEED_ADMIN_*` variables) and, only with
  `SEED_DEMO_DATA=true`, the demo data.

The seed is safe to run more than once, even twice at the same moment: it
only creates what is missing and never changes or deletes an existing
record. If a value is wrong it stops before writing anything, and if it
fails part-way nothing from that run is kept. Seeded records get no audit-log
rows: they are setup, not something a person did in the app.

To check what the seed left (read-only), run `npm run db:check-seed`.

Prisma Migrate is the **only** migration system. The reasons, and the rules
the seed follows, are in [ADR 0004](docs/adr/0004-database-setup-and-seeding.md).

#### Demo data (optional)

For a development or demo database, set `SEED_DEMO_DATA=true` before
seeding. It adds:

- 3 categories (`Demo Beverages`, `Demo Snacks`, `Demo Household`)
- 2 suppliers (`Demo Supplier: ...`)
- 6 products whose SKU starts with `DEMO-`, with their opening stock (one
  `IN` movement each, reference `SEED:OPENING-STOCK`)

No demo users are created. Demo data is **never** created when
`NODE_ENV=production`, even with `SEED_DEMO_DATA=true`. Running the seed
again does not add stock again or reset it: a demo product that already
exists is left exactly as it is.

### 5. Run

```bash
npm run dev     # development: restarts when you change a file
npm start       # production
```

Check it is running:

```bash
curl http://localhost:5000/api/healthroutes
# {"data":{"status":"OK","message":"BizTrack API is running"}}
```

### 6. Create the first admin

There is **no public sign-up**: only an admin can create accounts. The first
admin (the business owner) is created by the seed from these variables:

| Variable              | What it is                                 |
| --------------------- | ------------------------------------------ |
| `SEED_ADMIN_EMAIL`    | The owner's email                          |
| `SEED_ADMIN_PASSWORD` | Their password, **at least 12 characters** |
| `SEED_ADMIN_NAME`     | Optional, default `Owner`                  |

```bash
SEED_ADMIN_EMAIL=owner@shop.com SEED_ADMIN_PASSWORD='a-long-secret-password' npm run db:seed
```

It is skipped if the business already has an admin, and a bad value stops it
with a clear message. Remove `SEED_ADMIN_PASSWORD` from the environment
afterwards. That admin then creates everyone else (see [Managing users](#managing-users-admin)).

The admin and the demo data belong to a **business** (see
[Business data isolation](#business-data-isolation)). With no business in
the database, the seed creates one:

| Variable             | What it is                                                                 |
| -------------------- | -------------------------------------------------------------------------- |
| `SEED_BUSINESS_NAME` | Name of the business the seed creates when there is none (default `My business`) |
| `SEED_BUSINESS_ID`   | Seed this existing business. Required when the database has several businesses |

With exactly one business, the seed uses it. The roles are global and are
always seeded.

### 7. Add another business

Each customer business is created with its own first admin, from
environment variables only (never command-line arguments, which end up in
shell history):

```bash
BUSINESS_NAME='Corner Shop' \
BUSINESS_ADMIN_EMAIL=owner@corner.shop \
BUSINESS_ADMIN_PASSWORD='a-temporary-password' \
npm run business:create
```

`BUSINESS_ADMIN_NAME` is optional. The password must be 12–72 characters;
the admin must change it at first login. It refuses an email that already
exists (emails are unique across all businesses) and a business name that
already exists. Everything is created in one transaction, and it prints only
the new business id and the admin email. Run `npm run db:seed` first (it
needs the ADMIN role).

### Before migrating staging or production

The migration `20261213100000_business_data_isolation` gives every existing
row to one new business, `Default business`. Before it runs on a shared
database (staging, production):

1. Run the **read-only** preflight against that database and read the
   report (counts only, no data):
   `DATABASE_URL=... npm run tenancy:preflight`
2. Take a backup and check it can be restored.
3. Get the database owner's approval that all existing data belongs to one
   business.
4. Only then run `npm run db:migrate`.

After the migration, access tokens issued before it are refused (401):
users refresh or log in again. Details in
[ADR 0005](docs/adr/0005-business-data-isolation.md).

## npm scripts

| Script                   | What it does                                                       |
| ------------------------ | ------------------------------------------------------------------ |
| `npm start`              | Start the server                                                   |
| `npm run dev`            | Start with nodemon (auto-restart)                                  |
| `npm test`               | Run all tests                                                      |
| `npm run lint`           | Check code with ESLint and formatting with Prettier                |
| `npm run lint:fix`       | Fix what ESLint and Prettier can fix                               |
| `npm run format`         | Format all files with Prettier                                     |
| `npm run db:migrate`     | Apply database migrations, then generate Prisma Client            |
| `npm run db:generate`    | Generate Prisma Client only (`prisma generate`)                    |
| `npm run db:migrate:dev` | Create a new migration after changing `prisma/schema.prisma`       |
| `npm run db:seed`        | Add the roles, the first admin and optional demo data (see step 4) |
| `npm run db:check-seed`  | Check what the seed left in the database (read-only)               |
| `npm run business:create` | Create a business and its first admin (see step 7)                |
| `npm run tenancy:preflight` | Read-only report before the business migration (see above)      |
| `npm run db:test-database` | Create, migrate and test a disposable `biztrack_*_test` database (see Testing) |
| `npm run smoke:auth`     | Smoke-test accounts and sessions on a running server (see Testing) |
| `npm run smoke:money`    | Smoke-test exact money on a running server (see Testing)           |
| `npm run smoke:schema`   | Smoke-test the database rules on a running server (see Testing)    |
| `npm run smoke:stock`    | Check on a running server that stock is never oversold (see Testing) |
| `npm run smoke:sale-cost` | Check on a running server that sales keep their cost (see Testing) |
| `npm run smoke:void`     | Smoke-test voids and returns on a running server (see Testing)     |
| `npm run smoke:audit`    | Smoke-test the audit log on a running server (see Testing)         |
| `npm run smoke:lists`    | Check paginated lists on a running server, read-only (see Testing) |

## Using the API

### Log in

Accounts are created by an admin (see [Managing users](#managing-users-admin)).

```bash
# Log in to get an access token and a refresh token
curl -X POST http://localhost:5000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"ama@example.com","password":"a-good-password"}'
# {"data":{"user":{...},"accessToken":"eyJ...","refreshToken":"q3V...","expiresIn":900}}
```

Emails are trimmed and lower-cased, so ` Ama@Example.com` and
`ama@example.com` are the same account.

Send the **access token** on every other request. It is valid for
**15 minutes**.

```bash
curl http://localhost:5000/api/products \
  -H "Authorization: Bearer eyJ..."
```

Without a valid token you get **401**. With a role that is not allowed you
get **403**.

### Stay logged in: refresh and log out

When the access token expires (401), swap the **refresh token** for a new
pair. Each refresh token works **once**: always keep the new one.

```bash
curl -X POST http://localhost:5000/api/auth/refresh \
  -H "Content-Type: application/json" \
  -d '{"refreshToken":"q3V..."}'
# {"data":{"accessToken":"eyJ...","refreshToken":"Zx9...","expiresIn":900}}

# Log out: ends this login (no access token needed). Always 204.
curl -X POST http://localhost:5000/api/auth/logout \
  -H "Content-Type: application/json" \
  -d '{"refreshToken":"Zx9..."}'
```

| Token         | Lifetime                                               | Stored                                                                   |
| ------------- | ------------------------------------------------------ | ------------------------------------------------------------------------ |
| Access token  | 15 minutes                                             | By the client only. A JWT with just `sub` (user id) and `tokenVersion`   |
| Refresh token | 7 days, renewed on each use (`REFRESH_TOKEN_TTL_DAYS`) | By the client; the database keeps only a SHA-256 hash (`refresh_tokens`) |

- **Reuse is detected.** Using a refresh token a second time (for example a
  stolen copy) is refused and ends that whole login, so the thief and the real
  user both have to log in again. The user's other devices stay logged in.
- **The user is checked on every request.** The auth middleware loads the
  user from the database, so a role change applies at once, and a
  deactivated user, or a token issued before their access was revoked, gets
  **401**.
- Passwords are hashed with **bcrypt, cost 12**. Older cost-10 hashes are
  upgraded automatically the next time that user logs in.

### Managing users (ADMIN)

Only an ADMIN can create accounts and set roles. Everything is under
`/api/users` (the old `/api/admin/users` is gone; `GET /api/users` replaces it).

| Do this                   | Request                              | Body                          |
| ------------------------- | ------------------------------------ | ----------------------------- |
| List users                | `GET /api/users`                     |                               |
| See one user              | `GET /api/users/:id`                 |                               |
| Create a user             | `POST /api/users`                    | `{ "name", "email", "role" }` |
| Change a role             | `PATCH /api/users/:id/role`          | `{ "role" }`                  |
| Deactivate (someone left) | `PATCH /api/users/:id/deactivate`    |                               |
| Reactivate                | `PATCH /api/users/:id/activate`      |                               |
| Force a password reset    | `POST /api/users/:id/reset-password` |                               |

`role` is `ADMIN`, `MANAGER` or `STAFF`.

```bash
curl -X POST http://localhost:5000/api/users \
  -H "Authorization: Bearer <admin access token>" \
  -H "Content-Type: application/json" \
  -d '{"name":"Ama","email":"ama@example.com","role":"STAFF"}'
# {"data":{"user":{"id":12,...,"mustChangePassword":true},"temporaryPassword":"kP3x..."}}
```

- **Temporary passwords.** Creating a user and forcing a reset both return a
  `temporaryPassword` **once**: give it to the person privately. With it they
  can log in, but every request except `GET /api/auth/profile` and
  `POST /api/auth/change-password` gets **403 `PASSWORD_CHANGE_REQUIRED`**
  until they choose their own password.
- **Change a role**: applies on the user's next request, no new login needed.
- **Deactivate** takes effect **immediately**, in one transaction: the user is
  marked inactive, their `tokenVersion` is raised (every access token they hold
  stops working on their next request) and all their refresh tokens are
  revoked. They cannot log in. Their sales, purchases and stock movements are
  kept. **Reactivate** lets them log in again; old tokens stay invalid.
- **Force a password reset**: new temporary password, the user is logged out
  everywhere, and the old password stops working.
- An admin cannot change their own role, deactivate themselves or reset their
  own password this way (**409**), so there is always at least one admin.

### Change your own password

```bash
curl -X POST http://localhost:5000/api/auth/change-password \
  -H "Authorization: Bearer eyJ..." \
  -H "Content-Type: application/json" \
  -d '{"currentPassword":"kP3x...","newPassword":"my-own-password"}'
# {"data":{"accessToken":"eyJ...","refreshToken":"...","expiresIn":900}}
```

The new password needs 8-72 characters and must differ from the current one.
A wrong current password is **400 `BAD_REQUEST`**. All your other sessions
are logged out; keep the new tokens from the response.

### Record a sale

The seller is taken from the token, not from the request body.

```bash
curl -X POST http://localhost:5000/api/sales \
  -H "Authorization: Bearer eyJ..." \
  -H "Content-Type: application/json" \
  -d '{"items":[{"productId":1,"quantity":2}]}'
```

Send only `productId` and `quantity` for each item. **Prices, costs and the
total always come from the database**: anything else in the body
(`unitPrice`, `unit_price`, `unit_cost`, `total_amount`, `userId`, …) is
ignored.

- **The same product on two lines is merged** into one line with the total
  quantity, and the stock is checked for that total. Together the quantities
  must still fit the column (else **400**).
- An unknown product is **404**; a retired product, a product with no
  selling price, or not enough stock is **409**. Nothing is saved then.
- **Each line keeps the cost at the time of sale** in `unit_cost` (the
  product's `cost_price` at checkout). Changing a product's cost later does
  not change past sales, so profit stays right. `unit_cost` is `null` when
  the cost is not known: sales recorded before this was added, or a product
  with no `cost_price`.

```json
{ "sale_id": 12, "product_id": 1, "quantity": 3, "unit_price": "500.00", "total_price": "1500.00", "unit_cost": "300.00" }
```

`GET /api/reports/profit` uses those saved costs (money fields are
2-decimal strings, see below):

| Field                   | Meaning                                                                                  |
| ----------------------- | ---------------------------------------------------------------------------------------- |
| `grossSales`            | Sum of the totals of `COMPLETED` sales (voided sales are left out)                       |
| `returns`               | Refunds of partial returns on those sales                                                |
| `revenue`               | `grossSales - returns`                                                                   |
| `totalExpenses`         | Sum of all expenses                                                                      |
| `costOfGoodsSold`       | Sum of `(quantity - returned_quantity) × unit_cost` over lines of completed sales with a known cost |
| `grossProfit`           | `revenue - costOfGoodsSold`                                                              |
| `profit`                | `grossProfit - totalExpenses` (= revenue − cost of goods sold − expenses)                |
| `salesLinesWithoutCost` | Lines of completed sales, not fully returned, with no saved cost; left out of `costOfGoodsSold` (a count) |

`profit` used to be `revenue - totalExpenses`. Since the voids and returns
change it also subtracts the cost of goods sold, so it is the real net
profit. The dashboard uses the same numbers (`src/services/salesTotals.js`).

**For developers:** a sale loads all its products with one
`findMany({ where: { id: { in: [...] } } })`. Do not look products up one
by one in a loop.

### Money: exact, with two decimals

Every price and total is stored **exactly** as `DECIMAL(12,2)` (up to
9,999,999,999.99) and calculated without floating point, so reports match
receipts. Why: [ADR 0001](docs/adr/0001-money-as-decimal.md).

**Responses send money as a string with exactly 2 decimals.** A price that
is not set is `null`.

```json
{
  "data": {
    "id": 1,
    "name": "Soap",
    "cost_price": "300.00",
    "selling_price": "500.00"
  }
}
```

| Where                | Money fields                                                        |
| -------------------- | ------------------------------------------------------------------- |
| Products             | `cost_price`, `selling_price`                                       |
| Sales                | `total_amount`; each of `sale_items`: `unit_price`, `total_price`, `unit_cost` |
| Sale returns         | `total_amount`; each of `sale_return_items`: `unit_price`, `total_price` |
| Purchases            | `total_amount`; each of `purchase_items`: `unit_cost`, `total_cost` |
| Expenses             | `amount`                                                            |
| `GET /api/reports/…` | `totalSales`, `totalReturns`, `netSales`, `totalAmount`, `returnedAmount`, `netAmount`, `totalExpenses`, `revenue`, `grossSales`, `returns`, `profit`, `costOfGoodsSold`, `grossProfit` |
| `GET /api/dashboard` | `totalRevenue`, `totalExpenses`, `costOfGoodsSold`, `grossProfit`, `profit` |

Show these strings as they are, or parse them with a decimal library.
Do not turn them into JavaScript numbers to add them up.

**Sending money** (`cost_price`, `selling_price`, `unitCost`, `amount`):
a number (`19.99`) or a string (`"19.99"`).

| Rule                                          | Example refused (400 `VALIDATION_ERROR`) |
| --------------------------------------------- | ---------------------------------------- |
| At most 2 decimals (refused, never rounded)   | `1.005`                                  |
| At most 10 digits before the point            | `12345678901`                            |
| Not negative; an expense `amount` must be > 0 | `-1`, expense `0`                        |
| Plain digits only                             | `"1e3"`, `"1,50"`, `"abc"`, `true`       |

RWF has no cents in daily use, so whole numbers (`1500`) are fine; they are
returned as `"1500.00"`.

A total too large for the column is refused: a purchase with **400**
`VALIDATION_ERROR` (field `items` or `items.N`), a sale with **409**
`CONFLICT` (its total depends on the stored prices).

> **Breaking change:** these fields used to be JSON numbers (`500`). Update
> clients that compare or add them as numbers.

**For developers:** never add or multiply money with `Number`, `+` or `*`.
Use `src/utils/money.js` (`toMoney`, `lineTotal`, `sumMoney`,
`formatMoney`), which uses Prisma's `Decimal`. Validate money input with
`money()` from `src/validators/common.js`. Any `Decimal` in a response is
formatted for you by the app's JSON replacer.

### Database rules

The database itself refuses bad data, even if something gets past the API.
Why and how: [ADR 0002](docs/adr/0002-consistent-constrained-schema.md).

| Rule                                                               | Answer if broken                          |
| ------------------------------------------------------------------ | ----------------------------------------- |
| Names (categories, products, suppliers, roles, users) are required | 400 from Zod                              |
| Sale and purchase lines need a product and a quantity > 0          | 400 from Zod                              |
| Stock never goes below 0                                           | 409 `Insufficient stock…`                 |
| Prices, costs and totals are never negative; expenses are > 0      | 400 from Zod                              |
| A category name is used once (ignoring case, retired ones too)     | 409 `A category named "…" already exists` |

Zod and the services check these first. If a request still breaks one
(for example two sales of the last item at the same moment), the database
CHECK constraint stops it and the API answers **409 `CONFLICT`**, with the
constraint in `details`:

```json
{
  "error": {
    "code": "CONFLICT",
    "message": "Insufficient stock: stock cannot go below 0",
    "details": { "constraint": "inventory_quantity_check" }
  }
}
```

Dates are filled in by the database: every record's `created_at` (and a
sale's `sale_date`, a purchase's `purchase_date`) defaults to the moment it
is saved, and `updatedAt` / `updated_at` change on every edit. All are
ISO 8601 strings with a time zone. Suppliers now have a `created_at` too.

> **Breaking change:** a purchase returns `purchase_date` instead of the
> misspelt `purchase_datee`. All other response keys are unchanged.

Old sales and purchases recorded before attribution may still have no
`user_id` or `supplier_id` (`users` / `suppliers` is `null`). New ones
always have both.

**For developers:**

- Models are PascalCase and tables snake_case:
  `prisma.category`, `prisma.product`, `prisma.purchase`,
  `prisma.purchaseItem`, `prisma.sale`, `prisma.saleItem`,
  `prisma.supplier`, `prisma.role`, `prisma.user`, `prisma.inventory`,
  `prisma.inventoryMovement`, `prisma.expense`, `prisma.refreshToken`.
  Field and relation names (`isActive`, `purchase_items`, `suppliers`) are
  the API's keys and map to snake_case columns with `@map`.
- Do not set `created_at`, `sale_date`, `purchase_date` or `updatedAt` in
  code; the database and Prisma do it.
- CHECK constraints are not in `schema.prisma` (Prisma cannot describe
  them); they are in the migration. A new one also needs a message in
  `CHECK_MESSAGES` (`src/middleware/errorHandler.js`) and a line in
  `test/schema.test.js`.
- A migration that renames a column must be written by hand: Prisma would
  drop the column and re-create it, losing the data.

### Who made each record

Every sale, purchase and stock movement is recorded for the **logged-in
user** (the one in the token). A `userId` sent in the request body is
ignored, so nobody can record something in another person's name.

| Record                                   | Saved as                      | Set from      |
| ---------------------------------------- | ----------------------------- | ------------- |
| Sale (`POST /api/sales`)                 | `sales.user_id`               | the token     |
| Purchase (`POST /api/purchase`)          | `purchases.user_id`           | the token     |
| Stock in / out (`POST /api/inventory/…`) | `inventory_movements.user_id` | the token     |
| Stock moved by a sale or purchase        | `inventory_movements.user_id` | same as above |
| Void of a sale or purchase               | `voided_by` and the movements' `user_id` | the token |
| Partial return of a sale                 | `sale_returns.user_id` and the movements' `user_id` | the token |

- `POST /api/purchase` takes `{ "supplierId": 1, "items": [...] }`; it no
  longer needs a `userId`.
- `PUT /api/purchase/:id` can only change the supplier
  (`{ "supplierId": 2 }`). Who recorded the purchase never changes (a
  `userId` in the body is ignored). Money, items, status or void fields get
  **400** (see [Correcting mistakes](#correcting-mistakes-voids-and-returns)).
- `GET /api/inventory/movements` shows who moved the stock as
  `"user": { "id": 7, "name": "Ama" }`. Movements recorded before this
  feature have `"user": null`.

### Stock is never oversold

Two cashiers can check out the last item at the same moment: only one
sale gets it. The other gets **409**:

```json
{ "error": { "code": "CONFLICT", "message": "Insufficient stock for product 1. Available quantity: 0", "details": null } }
```

- A sale is **all or nothing**. If any product is short, nothing is sold,
  no stock is taken and no sale is saved. The same product on two lines is
  checked for the total.
- `POST /api/inventory/stock-out` follows the same rule (409 if there is not
  enough; the message names the product).
- The database refuses negative stock too (`CHECK (quantity >= 0)`). If
  that ever fires, the API answers **409** `Insufficient stock: stock cannot
  go below 0`, with the constraint in `details`.

**For developers:** never read the stock and then write it. Take stock only
through `src/services/stockService.js`:

- `takeStock(db, { productId, quantity })` runs one atomic
  `updateMany({ where: { productId, quantity: { gte: quantity } }, data: { quantity: { decrement: quantity } } })`.
  If it changes no row (`count = 0`) it throws a 409, which undoes the
  surrounding transaction.
- `takeStockForLines(db, lines)` does the same for a whole sale: repeated
  products are added up, and products are taken in id order so two sales
  can never deadlock each other.
- Pass `tx` (the transaction) as `db`, so the stock and the records that go
  with it are saved together.
- Voiding a purchase takes its stock back out with `takeStockForLines` too.

### Correcting mistakes: voids and returns

Sales and purchases are **never deleted, and their money is never edited**.
A mistake is corrected with a visible reversal, so the books always balance
and the history stays complete.

Every sale and purchase has a `status`:

| Field         | Meaning                                                        |
| ------------- | -------------------------------------------------------------- |
| `status`      | `COMPLETED` (normal) or `VOIDED` (cancelled, kept for history) |
| `voided_by`   | Id of the user who voided it (taken from the token)            |
| `voided_at`   | When it was voided (set by the server)                         |
| `void_reason` | Why (not blank, at most 500 characters; stored trimmed)        |

The database refuses a `VOIDED` row without all three details, and a
`COMPLETED` row with any of them. Clients can never set these fields
directly: they are stripped from void bodies and refused by `PUT`.

**Void a sale or a purchase** (ADMIN, MANAGER):

```bash
curl -X POST http://localhost:5000/api/sales/12/void \
  -H "Authorization: Bearer eyJ..." -H "Content-Type: application/json" \
  -d '{"reason":"Rang up the wrong customer"}'
```

`POST /api/purchase/:id/void` works the same way. Each runs in **one
transaction** that first locks the sale or purchase row:

- **Sale:** every unit still with the customer (`quantity - returned_quantity`
  per line) goes back into stock with an `IN` movement (reference
  `SALE-<id>-VOID`). Units already returned are not added twice.
- **Purchase:** the stock it added is taken back out with the atomic stock
  helper, and one `OUT` movement per product (reference
  `PURCHASE-<id>-VOID`). If some of that stock has already been sold, the
  void is refused with **409** and nothing changes, for any product:

  ```json
  { "error": { "code": "CONFLICT", "message": "Cannot void purchase 7: insufficient stock for product 3 (required 10, available 6)", "details": { "productId": 3, "required": 10, "available": 6 } } }
  ```

- An unknown id is **404**. Voiding twice is **409**. A voided purchase
  cannot be edited (**409**), and a voided sale cannot take returns (**409**).
- Voided records stay in `GET` lists, with `status`, `void_reason` and
  `voidedBy: { id, name }`. Reports and the dashboard leave them out.

**Partial return of a sale** (ADMIN, MANAGER): some units come back, and the
sale stays `COMPLETED`.

```bash
curl -X POST http://localhost:5000/api/sales/12/returns \
  -H "Authorization: Bearer eyJ..." -H "Content-Type: application/json" \
  -d '{"reason":"Damaged in the box","items":[{"saleItemId":31,"quantity":1}]}'
```

- Lines are named by **sale line id** (`sale_items[].id` from
  `GET /api/sales/:id`). The same line twice in one request is added up.
- The refund is the quantity times the price the line was sold at
  (Decimal, exact). Prices or totals sent by the client are ignored.
- You cannot return more than is left on a line, counting earlier returns
  (**409**, `details` gives `saleItemId`, `requested` and `returnable`). A
  line from another sale is **404**.
- The units go back into stock with `IN` movements (reference
  `SALE-<id>-RETURN-<returnId>`). Each line's `returned_quantity` goes up,
  and the return appears under `sale_returns` on the sale. The sale and its
  lines are never rewritten.

**No deletes:** `DELETE /api/purchase/:id` and `DELETE /api/sales/:id`
answer **405** `METHOD_NOT_ALLOWED` and point to `/void`.

**Reports:** revenue counts only `COMPLETED` sales, minus the refunds of
their returns; cost of goods sold leaves out voided sales and returned
units (see the profit table above). `GET /api/reports/revenue` returns
`revenue` (net), `grossSales` and `returns`. `/sales-summary` adds
`totalReturns`, `netSales` and `numberOfReturns`, and each day adds
`numberOfReturns`, `returnedAmount` and `netAmount`; returns are counted on
the day they happen (Africa/Kigali). The dashboard's `totalSales`,
`totalRevenue`, `costOfGoodsSold`, `grossProfit` and `profit` follow the
same rules.

**For developers:** voids and returns lock the sale or purchase row
(`SELECT ... FOR UPDATE`, in `src/services/recordLocks.js`) before they read
it. Two at once on the same record therefore run one after the other, and
stock is never reversed twice. Use `src/services/salesTotals.js` for any
new revenue, cost or profit figure, so reports and the dashboard agree.

### Audit log: who changed what, and when

Every change to the records below writes **one audit row**: who did it (the
logged-in user, never a user id from the body), what it was before, what it
is now, the IP address and the time. The row is saved **in the same
transaction** as the change: if it cannot be saved, the change is rolled
back, so nothing changes without a record. Design:
[ADR 0003](docs/adr/0003-audit-log.md).

| Action                                         | `entity`      | `action` | `before` → `after`                                   |
| ---------------------------------------------- | ------------- | -------- | ---------------------------------------------------- |
| Create a product                               | `PRODUCT`     | CREATE   | `null` → the new product                             |
| Edit a product (name, SKU, **prices**, …)      | `PRODUCT`     | UPDATE   | only the fields that changed                         |
| Retire / restore a product                     | `PRODUCT`     | UPDATE   | `{ isActive: true }` → `{ isActive: false }` (or back) |
| Create a user                                  | `USER`        | CREATE   | `null` → name, email, role, isActive, mustChangePassword |
| Change a role, deactivate, activate            | `USER`        | UPDATE   | the field that changed (`role`, `isActive`)          |
| Force a password reset                         | `USER`        | UPDATE   | `{ mustChangePassword }` → `{ mustChangePassword: true, passwordReset: true }` |
| Record a sale                                  | `SALE`        | CREATE   | `null` → the sale and its lines (price, cost)        |
| Void a sale                                    | `SALE`        | VOID     | status and void details, plus the stock put back     |
| Partial return                                 | `SALE_RETURN` | CREATE   | `null` → the return, its lines and refund            |
| Record a purchase                              | `PURCHASE`    | CREATE   | `null` → the purchase and its lines                  |
| Change a purchase's supplier                   | `PURCHASE`    | UPDATE   | `{ supplier_id }` → `{ supplier_id }`                |
| Void a purchase                                | `PURCHASE`    | VOID     | status and void details, plus the stock taken out    |
| Record / edit an expense                       | `EXPENSE`     | CREATE / UPDATE | `null` → the expense / only the fields that changed |
| Delete an expense                              | `EXPENSE`     | DELETE   | the whole expense → `null`                           |
| Stock in / stock out                           | `INVENTORY`   | UPDATE   | `{ quantity }` → `{ quantity, movement }` (`entity_id` is the product) |

Money is stored as `"12.50"` strings, dates as ISO strings. Rows **never**
contain a password, password hash, temporary password, token or
`tokenVersion`. Categories, suppliers, logins, logouts and changing your own
password are not audited. A request that is refused (4xx) changes nothing
and writes no row; neither does an update that changes no value (the same
values sent again, re-activating an active user, the same role or
supplier). Deactivating a user who is already inactive changes nothing at
all (no new token revocation either) and writes no row. A password reset is
always logged.

**Reading the log (ADMIN only):** `GET /api/audit-logs`. MANAGER and STAFF
get **403**, no token **401**. All query parameters are optional:

| Parameter  | Example                         | Meaning                                                                  |
| ---------- | ------------------------------- | ------------------------------------------------------------------------ |
| `actorId`  | `actorId=2`                     | Changes made by this user                                                |
| `action`   | `action=VOID`                   | `CREATE`, `UPDATE`, `VOID` or `DELETE`                                   |
| `entity`   | `entity=PRODUCT`                | `PRODUCT`, `USER`, `SALE`, `SALE_RETURN`, `PURCHASE`, `EXPENSE`, `INVENTORY` |
| `entityId` | `entity=PRODUCT&entityId=5`     | One record. Needs `entity` (ids repeat across tables)                   |
| `from`     | `from=2026-12-01`               | From the start of that day in Kigali, or an exact time: `from=2026-12-01T08:00:00Z` |
| `to`       | `to=2026-12-01`                 | Until the end of that day in Kigali, or up to an exact time (included)  |
| `page`     | `page=2`                        | Page number, from 1 (default 1)                                          |
| `pageSize` | `pageSize=50`                   | Rows per page, 1–100 (default 20)                                        |

Rows come **newest first**. Who changed product 5's price last week:

```bash
curl "http://localhost:5000/api/audit-logs?entity=PRODUCT&entityId=5&from=2026-12-01&to=2026-12-07" \
  -H "Authorization: Bearer <admin access token>"
```

```json
{
  "data": {
    "logs": [
      {
        "id": 42,
        "actor_id": 2,
        "action": "UPDATE",
        "entity": "PRODUCT",
        "entity_id": 5,
        "before": { "selling_price": "10.00" },
        "after": { "selling_price": "12.00" },
        "ip": "203.0.113.7",
        "timestamp": "2026-12-03T08:15:02.118Z",
        "actor": { "id": 2, "name": "Ama", "email": "ama@example.com" }
      }
    ],
    "pagination": { "page": 1, "pageSize": 20, "total": 1, "totalPages": 1 }
  }
}
```

Errors: an unknown parameter, an unknown `action` or `entity`, an id that is
not a positive whole number, `entityId` without `entity`, a date that does
not exist (`2026-02-30`), a date-time without a time zone, `to` before
`from`, or `pageSize` over 100 is **400** `VALIDATION_ERROR`, with the
problem in `details`. The log is **read-only**: `POST`, `PUT`, `PATCH` and
`DELETE` on `/api/audit-logs` (or `/api/audit-logs/:id`) are **405**
`METHOD_NOT_ALLOWED`. The database also refuses `UPDATE`, `DELETE` and
`TRUNCATE` on `audit_logs` (a trigger), and a user who has audit rows
cannot be deleted (`ON DELETE RESTRICT`).

**IP address:** this is `req.ip`. Behind a proxy or load balancer, set
`TRUST_PROXY` to the number of proxies (e.g. `1`), otherwise every row shows
the proxy's address. Clients cannot fake it with an `X-Forwarded-For`
header. It is `null` when unknown.

**For developers:** a new service function that changes data must call
`recordAudit(tx, { actor, action, entity, entityId, before, after })` from
`src/services/auditService.js` **with the transaction client `tx`** of the
change, and pass the actor from the request (`actorFromRequest(req)`, or
`userId: req.user.id` plus `ip: req.ip`). `test/auditLogs.test.js` lists
every write route: a new one must be added there (or to its not-audited
list, with a reason), or the tests fail.

### Business data isolation

Many businesses share one BizTrack server and one database, and each one
sees **only its own data**. Every user belongs to exactly one business.

- **The business comes from your access token**, never from the request.
  At login the token gets your user's `businessId`; every request runs in
  that business. A `businessId` sent in the body, query, URL or headers is
  ignored for choosing the business, and naming another business in data is
  refused.
- **Another business's record does not exist for you.** Reading, changing,
  deleting, voiding or returning a record of another business, or listing
  the stock movements of its product, answers exactly like an id that does
  not exist: `404 NOT_FOUND`. Using its id in your data (for example
  another business's product in a sale, or its category in a product) gets
  exactly the answer an id that does not exist gets (`404 NOT_FOUND`, or
  `400` where the endpoint answers 400 for a missing linked id), and
  nothing is written.
- **Lists, reports, the dashboard and the audit log** count and show only
  your business.
- **SKUs and category names are unique per business.** Two businesses can
  both sell SKU `PROD001`; a second `PROD001` in the same business is
  `409 CONFLICT`.
- **Tokens from before this change** carry no business and are refused with
  `401`; refresh (`POST /api/auth/refresh`) or log in again. A token whose
  business does not match its user's business is also `401`.
- Emails are unique across **all** businesses, so login needs only email
  and password.

How it works (one shared database, a `business_id` on every business
table, a Prisma extension that scopes every query and fails closed, and
composite foreign keys): [ADR 0005](docs/adr/0005-business-data-isolation.md).

### Lists: pagination, sorting, search and filters

Every list returns **one page**, never the whole table:

```json
{
  "data": [{ "id": 41, "total_amount": "1500.00", "sale_date": "..." }],
  "meta": { "page": 2, "limit": 20, "total": 57 }
}
```

`total` is the number of rows that match **all** your filters, before
paging (here: 57 sales, so 3 pages of 20). `data` is still the list, so
code that reads `data` keeps working.

**Query parameters on every list:**

| Parameter | Default | Rules |
| --------- | ------- | ----- |
| `page`    | `1`     | whole number ≥ 1. A page past the end returns `data: []` with the real `total` |
| `limit`   | `20`    | whole number from 1 to **100** |
| `sort`    | see below | one of the fields listed for that endpoint |
| `order`   | see below | `asc` or `desc` |

Rows with the same sort value (same date, same name) are ordered by `id`, so
paging never shows a row twice or skips one. With no `sort`/`order`, each
list keeps the order it always had.

| Endpoint | `sort` fields (default first) | Default order | Filters |
| -------- | ----------------------------- | ------------- | ------- |
| `GET /api/products` | `id`, `name`, `sku`, `cost_price`, `selling_price` | `asc` | `search`, `categoryId`, `isActive` |
| `GET /api/sales` | `id`, `sale_date`, `total_amount` | `desc` (newest first) | `startDate`, `endDate` on `sale_date` |
| `GET /api/purchase` | `id`, `purchase_date`, `total_amount` | `asc` | `startDate`, `endDate` on `purchase_date` |
| `GET /api/expenses` | `id`, `expenseDate`, `amount`, `title` | `asc` | `startDate`, `endDate` on `expenseDate` |
| `GET /api/inventory/movements` | `createdAt`, `id`, `quantity` | `asc` | `startDate`, `endDate` on `createdAt` |
| `GET /api/inventory/movements/product/:productId` | `createdAt`, `id`, `quantity` | `asc` | `startDate`, `endDate` on `createdAt` |
| `GET /api/inventory` | `id`, `quantity`, `updatedAt` | `asc` | – |
| `GET /api/suppliers` | `id`, `name`, `created_at` | `asc` | – |
| `GET /api/category` | `id`, `name`, `created_at` | `asc` | – (active categories) |
| `GET /api/users` | `id`, `name`, `email`, `created_at` | `asc` | – |

**Filters:**

- `startDate`, `endDate`: a day (`2026-12-01`) or an exact time with a time
  zone (`2026-12-01T08:30:00Z`). A day is a whole **Kigali** day, as in the
  reports: `endDate=2026-12-31` includes everything up to 23:59:59 that day.
  Either one can be given alone. An impossible date (`2026-02-30`) or an
  `endDate` before `startDate` is a 400.
- `search` (products): finds the text anywhere in the **name or the SKU**,
  ignoring case. `%` and `_` are searched as plain characters. 1–100
  characters.
- `categoryId` (products): only products of that category.
- `isActive` (products): `true` (the default, active products) or `false`
  (retired products, **ADMIN only**: other roles get 403).

Filters, sorting and paging combine:

```bash
# Sales of December 2026, biggest first, second page of 50
curl -H "Authorization: Bearer $TOKEN" \
  "http://localhost:5000/api/sales?startDate=2026-12-01&endDate=2026-12-31&sort=total_amount&order=desc&page=2&limit=50"

# Active products of category 3 whose name or SKU contains "cola", by name
curl -H "Authorization: Bearer $TOKEN" \
  "http://localhost:5000/api/products?search=cola&categoryId=3&sort=name"

# Retired products (ADMIN)
curl -H "Authorization: Bearer $TOKEN" "http://localhost:5000/api/products?isActive=false"

# Stock movements of one day
curl -H "Authorization: Bearer $TOKEN" \
  "http://localhost:5000/api/inventory/movements?startDate=2026-12-05&endDate=2026-12-05"
```

Every value is checked with Zod before the database is used: a `limit`
over 100, a `page` of 0, a `sort` field that is not in the list, an `order`
other than `asc`/`desc`, a bad date or an **unknown parameter** is a
`400 VALIDATION_ERROR` naming the field. `sort` is matched against a fixed
list, never passed to the database as text. Lists are always inside your
business ([Business data isolation](#business-data-isolation)), so `total`
never counts another business's rows.

The audit log (`GET /api/audit-logs`) was paginated before this and keeps
its own parameters (`page`, `pageSize`, `from`, `to`) and response
(`data: { logs, pagination }`); see [Audit log](#audit-log-who-changed-what-and-when).

**Indexes.** Every list filters by business first, so each index starts
with `business_id`: `(business_id, sale_date)`, `(business_id, purchase_date)`,
`(business_id, expense_date)`, `(business_id, created_at)` on movements, and
`(business_id, name)`, `(business_id, category_id)`, `(business_id, is_active)`
on products (SKU uses the unique `(business_id, sku)`). Migration
`20261216100000_list_filter_indexes`.

### Endpoints and who can call them

"Everyone" means any logged-in user with the ADMIN, MANAGER or STAFF role.

| Method | Path                                          | Who can call it                                     |
| ------ | --------------------------------------------- | --------------------------------------------------- |
| GET    | `/api/healthroutes`                           | Public                                              |
| POST   | `/api/auth/login`                             | Public                                              |
| POST   | `/api/auth/refresh`                           | Public (refresh token in body)                      |
| POST   | `/api/auth/logout`                            | Public (refresh token in body)                      |
| GET    | `/api/auth/profile`                           | Any logged-in user (also with a temporary password) |
| POST   | `/api/auth/change-password`                   | Any logged-in user (also with a temporary password) |
| GET    | `/api/products`                               | Everyone                                            |
| GET    | `/api/products/:id`                           | Everyone                                            |
| POST   | `/api/products`                               | ADMIN, MANAGER                                      |
| PUT    | `/api/products/:id`                           | ADMIN, MANAGER                                      |
| DELETE | `/api/products/:id`                           | ADMIN                                               |
| PATCH  | `/api/products/:id/restore`                   | ADMIN                                               |
| GET    | `/api/inventory`                              | Everyone                                            |
| GET    | `/api/inventory/product/:productId`           | Everyone                                            |
| GET    | `/api/inventory/movements`                    | Everyone                                            |
| GET    | `/api/inventory/movements/product/:productId` | Everyone                                            |
| POST   | `/api/inventory/stock-in`                     | ADMIN, MANAGER                                      |
| POST   | `/api/inventory/stock-out`                    | ADMIN, MANAGER                                      |
| GET    | `/api/suppliers`                              | Everyone                                            |
| GET    | `/api/suppliers/:id`                          | Everyone                                            |
| POST   | `/api/suppliers`                              | ADMIN, MANAGER                                      |
| GET    | `/api/category`                               | ADMIN, MANAGER                                      |
| GET    | `/api/category/:id`                           | ADMIN, MANAGER                                      |
| POST   | `/api/category`                               | ADMIN, MANAGER                                      |
| PUT    | `/api/category/:id`                           | ADMIN, MANAGER                                      |
| DELETE | `/api/category/:id`                           | ADMIN                                               |
| GET    | `/api/purchase`                               | Everyone                                            |
| GET    | `/api/purchase/:id`                           | Everyone                                            |
| POST   | `/api/purchase`                               | ADMIN, MANAGER                                      |
| PUT    | `/api/purchase/:id` (supplier only)           | ADMIN, MANAGER                                      |
| POST   | `/api/purchase/:id/void`                      | ADMIN, MANAGER                                      |
| DELETE | `/api/purchase/:id` (always 405: void instead) | Any logged-in user                                 |
| GET    | `/api/sales`                                  | Everyone                                            |
| GET    | `/api/sales/:id`                              | Everyone                                            |
| POST   | `/api/sales`                                  | Everyone                                            |
| POST   | `/api/sales/:id/void`                         | ADMIN, MANAGER                                      |
| POST   | `/api/sales/:id/returns`                      | ADMIN, MANAGER                                      |
| DELETE | `/api/sales/:id` (always 405: void instead)   | Any logged-in user                                  |
| GET    | `/api/expenses`                               | ADMIN, MANAGER                                      |
| GET    | `/api/expenses/:id`                           | ADMIN, MANAGER                                      |
| POST   | `/api/expenses`                               | ADMIN, MANAGER                                      |
| PUT    | `/api/expenses/:id`                           | ADMIN, MANAGER                                      |
| DELETE | `/api/expenses/:id`                           | ADMIN                                               |
| GET    | `/api/reports/sales-summary`                  | ADMIN, MANAGER                                      |
| GET    | `/api/reports/expense-summary`                | ADMIN, MANAGER                                      |
| GET    | `/api/reports/revenue`                        | ADMIN, MANAGER                                      |
| GET    | `/api/reports/profit`                         | ADMIN, MANAGER                                      |
| GET    | `/api/dashboard`                              | ADMIN, MANAGER                                      |
| GET    | `/api/users`                                  | ADMIN                                               |
| POST   | `/api/users`                                  | ADMIN                                               |
| GET    | `/api/users/:id`                              | ADMIN                                               |
| PATCH  | `/api/users/:id/role`                         | ADMIN                                               |
| PATCH  | `/api/users/:id/deactivate`                   | ADMIN                                               |
| PATCH  | `/api/users/:id/activate`                     | ADMIN                                               |
| POST   | `/api/users/:id/reset-password`               | ADMIN                                               |
| GET    | `/api/audit-logs`                             | ADMIN                                               |
| POST, PUT, PATCH, DELETE | `/api/audit-logs` and `/api/audit-logs/:id` (always 405: read-only) | ADMIN       |

There is no public sign-up (`/api/auth/register` was removed) and
`/api/admin/users` was merged into `/api/users`.

A test (`test/authCoverage.test.js`) checks that every route except the
public ones needs a login. If you add a route without `authMiddleware`, the
tests fail.

### Retired products

Deleting a product does not remove it. It is **retired** (`isActive = false`),
so past sales and purchases still point to it.

- Retired products are hidden from product lists (an ADMIN can list them
  with `GET /api/products?isActive=false`), and from `GET /:id` for
  everyone except ADMIN.
- They cannot be edited, sold, purchased or stocked in (**409**). Stock-out
  is still allowed, to write off what is left.
- An ADMIN can bring one back with `PATCH /api/products/:id/restore`.

Categories work the same way: `DELETE /api/category/:id` retires one
(`isActive = false`) and keeps the row. A retired category answers **404**
to `GET`, `PUT` and `DELETE`. Category responses list only active products.
Category names are unique, ignoring case, across active **and** retired
categories, so a retired category's name cannot be reused (**409**, which
says it belongs to a retired category).

### Responses and errors

A successful response puts the result under `data`:

```json
{ "data": { "id": 1, "name": "Soap", "sku": "SOAP-1" } }
```

Lists add `meta: { page, limit, total }` next to `data` (see
[Lists](#lists-pagination-sorting-search-and-filters)).

A failed response always has the same shape:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Validation failed",
    "details": [
      {
        "location": "body",
        "field": "selling_price",
        "message": "Selling price cannot be negative"
      }
    ]
  }
}
```

| Status | `code`                     | When                                                                                                                         |
| ------ | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 400    | `VALIDATION_ERROR`         | Invalid body (checked with Zod), invalid JSON or invalid id                                                                  |
| 400    | `BAD_REQUEST`              | Referenced record does not exist (Prisma `P2003`); wrong current password on change-password                                 |
| 401    | `UNAUTHORIZED`             | Missing, invalid or expired token; wrong email or password; deactivated user; revoked session; used or unknown refresh token |
| 403    | `FORBIDDEN`                | Your role is not allowed                                                                                                     |
| 403    | `PASSWORD_CHANGE_REQUIRED` | You still have a temporary password from an admin; change it first                                                           |
| 404    | `NOT_FOUND`                | Record or route does not exist (also Prisma `P2025`)                                                                         |
| 405    | `METHOD_NOT_ALLOWED`       | `DELETE` on a sale or purchase (void it instead); any write to the audit log (it is read-only)                               |
| 409    | `CONFLICT`                 | Duplicate value (Prisma `P2002`, e.g. email, SKU or category name), retired product, not enough stock, already voided, nothing left to return, a database CHECK rule |
| 500    | `INTERNAL_ERROR`           | Unexpected error; the message is always generic                                                                              |

`details` is `null` when there is nothing more to say. When
`NODE_ENV=production`, a 500 never includes the stack trace or the internal
error message. Outside production it adds `details.message` and `stack` to
help with debugging.

**For developers:** throw one of the classes from `src/utils/AppError.js`
(`ValidationError`, `UnauthorizedError`, `ForbiddenError`, `NotFoundError`,
`ConflictError`) and let it bubble up. Express 5 sends errors from async
handlers to `src/middleware/errorHandler.js`, so controllers do not need
`try/catch`.

### Input validation

Every request is checked with [Zod](https://zod.dev) **before** it reaches a
controller, so services only ever receive valid data.

- **URL ids** (`:id`, `:productId`) must be plain positive integers: `5` is
  fine; `0`, `-1`, `1.5`, `05`, `1e3` and `abc` get **400**.
- **Bodies** must match the schema for that endpoint. Numbers sent as text
  (`"12"`) are turned into numbers, and text is trimmed.
- **Unknown fields are dropped.** For example `isActive` on a product,
  `password` or `isActive` when an admin creates a user, and `userId` on a
  sale are ignored, not saved. The exception is `PUT /api/purchase/:id`: a
  field it cannot change (items, amounts, status, void details) gets
  **400**, so a money correction is never silently ignored.
- All problems are reported at once. Each entry in `details` says where it
  is (`params`, `query` or `body`), which field, and what is wrong.

**For developers:** schemas live in `src/validators/`, one file per resource.
Each file exports ready-made sets for `validate()`:

```js
// src/routes/productRoutes.js
router.put(
  "/:id",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER"),
  validate(productRequests.update), // { params: idParams(), body: updateProductSchema }
  productController.updateProduct,
);
```

`validate()` accepts any of `{ body, params, query }`. Put it after the login
and role checks, so an unauthenticated caller gets 401/403, not a list of
field errors. Services should not repeat these checks; they only enforce
rules that need the database (not found, retired product, not enough stock,
duplicate email). Tests fail if a route with a URL parameter or a body has
no validation.

### Security

Common web attacks are blocked by default (`src/middleware/security.js`):

| Protection       | What it does                                                                                   |
| ---------------- | ---------------------------------------------------------------------------------------------- |
| Security headers | [helmet](https://helmetjs.github.io/): `nosniff`, no framing, HSTS, CSP, no `X-Powered-By`     |
| CORS             | Only websites in `CORS_ORIGINS` can call the API from a browser                                |
| Body size        | JSON bodies over **100kb** get **413** `PAYLOAD_TOO_LARGE`                                     |
| Login rate limit | **5 attempts per minute per IP + email** on `POST /api/auth/login`, then **429**               |
| API rate limit   | **300 requests per 15 minutes per IP** for the whole API (health check excluded), then **429** |

A rate-limited response looks like every other error, and says when to retry:

```
HTTP/1.1 429 Too Many Requests
Retry-After: 52
RateLimit-Policy: "5-in-1min"; q=5; w=60
{ "error": { "code": "TOO_MANY_REQUESTS", "message": "Too many login attempts. Please wait a minute and try again.", "details": null } }
```

Settings (in `.env`, checked at startup; a bad value stops the app):

| Variable                     | Default  | Notes                                                                                                                                                 |
| ---------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CORS_ORIGINS`               | none     | Comma-separated full URLs, e.g. `https://app.example.com`. **Required in production.**                                                                |
| `TRUST_PROXY`                | `false`  | Number of proxies in front of the app. `1` on most hosts (Render, Railway, Heroku, Fly.io). `true` is refused, because it lets clients fake their IP. |
| `LOGIN_RATE_LIMIT_MAX`       | `5`      | Login attempts per window, per IP + email                                                                                                             |
| `LOGIN_RATE_LIMIT_WINDOW_MS` | `60000`  | 1 minute                                                                                                                                              |
| `API_RATE_LIMIT_MAX`         | `300`    | Requests per window, per IP                                                                                                                           |
| `API_RATE_LIMIT_WINDOW_MS`   | `900000` | 15 minutes                                                                                                                                            |
| `REFRESH_TOKEN_TTL_DAYS`     | `7`      | Days a refresh token stays valid if unused (1-90)                                                                                                     |

Notes:

- Postman, curl and other servers send no `Origin` header, so CORS does not
  apply to them; they still need a valid token.
- Rate-limit counts are kept in memory. They reset when the app restarts and
  are per instance; running several instances needs a shared store (e.g. Redis).
- If `TRUST_PROXY` is wrong behind a proxy, every client looks like the proxy
  and shares one budget. Check with your host how many proxies sit in front.

## Project structure

```
prisma/
  schema.prisma       database tables (PascalCase models, snake_case tables)
  migrations/         database changes, in order (never edit one that has been applied)
  seed.js             adds the roles, the first admin and optional demo data (npm run db:seed)
src/
  server.js           checks the config, then starts the server
  app.js              Express app: middleware and routes (no port, so tests can load it)
  config/             env.js (config check), security.js (CORS, proxy, rate limits), prisma.js (database client),
                      tenantContext.js (the current business, per request) and tenantExtension.js (scopes every query to it)
  routes/             URLs, plus which login and roles each one needs
  middleware/         authMiddleware (login), roleMiddleware (roles), validator, errorHandler, security
  controllers/        read the request, send the response
  services/           business rules and database work
  validators/         Zod schemas for request params, query and bodies (one file per resource;
                      listQuery.js: page, limit, sort, order and date ranges shared by every list)
  utils/              helpers (JWT, passwords, money, pagination, AppError classes)
scripts/              smoke-auth.js, smoke-money.js, smoke-schema.js, smoke-stock.js, smoke-sale-cost.js, smoke-void.js, smoke-audit.js, smoke-lists.js: smoke tests against a running server
                      check-seed.js: read-only check of what the seed left (npm run db:check-seed)
                      create-business.js: a new business and its first admin (npm run business:create)
                      tenancy-preflight.js: read-only report before the business migration (npm run tenancy:preflight)
                      disposable-db.js, testDatabaseGuard.js: the guarded test database (npm run db:test-database)
docs/adr/             architecture decision records (why things are the way they are)
test/                 automated tests (*.test.js)
```

A request goes: **route → middleware → controller → service → database**.

## Testing

```bash
npm test
```

The tests use a **fake database**, so they never touch real data and do not
need PostgreSQL or a `.env` file. They run on Node 20.19+ and Node 24.

`test/listPagination.test.js` checks every list's paging, sorting, date
ranges and product filters (the exact database query each one makes), and
`test/listPagination.db.test.js` checks them on real PostgreSQL (see below).

`test/stockConcurrency.test.js` fires **20 sales at once for 10 units** and
checks that exactly 10 succeed and the stock ends at 0. Its fake database
behaves like Postgres where it matters: requests interleave, the conditional
update is atomic, negative stock is refused, and a failed transaction is
rolled back.

### Tests on real PostgreSQL

Three test files need a real database and are **skipped** unless
`SEED_TEST_DATABASE_URL` is set:

- `test/seed.db.test.js` runs the seed: twice in a row, four times at the
  same moment (the advisory lock), with a database error part-way through
  (the rollback), with demo data off or in production, and the same demo
  SKUs in two businesses.
- `test/tenancy.db.test.js` checks [business data isolation](#business-data-isolation)
  through the real API: business A gets exactly the "missing id" answer
  (404) for every id of business B on all 27 id routes, cannot link B's ids,
  sees only its own lists, reports and audit log, can reuse B's SKU but not
  its own (409); plus 300 interleaved requests, concurrent writes, token
  checks, missing business context and the composite foreign keys.
- `test/listPagination.db.test.js` checks [paginated lists](#lists-pagination-sorting-search-and-filters):
  pages of 10/10/5 with no row twice, totals after filtering, sorting,
  whole Kigali days on every date range, case-insensitive search by name or
  SKU (`%` and `_` literal), category and active filters, that another
  business's rows are never counted, and that the new indexes exist.

**Never point them at your development database.** Many files load `.env`,
and `.env` fills in any variable that is not set, so an unset or empty
`DATABASE_URL` silently means your development database. Use the guarded
script, which uses the server, user and password of `.env` but only a
database named `biztrack_<name>_test`:

```bash
npm run db:test-database -- create  biztrack_isolation_test   # refuses if it already exists
npm run db:test-database -- migrate biztrack_isolation_test
npm run db:test-database -- test    biztrack_isolation_test   # the whole suite, DB tests included
```

Every step refuses, before connecting, a name that is not
`biztrack_<name>_test`, the `.env` database, `postgres`/`template*`, or a
host other than localhost. `migrate` and `test` then ask the server
`SELECT current_database()` and stop unless it is that database; Prisma is
started with `DATABASE_URL` set explicitly, so `.env` cannot replace it.
The test files themselves check the name and `current_database()` again
before writing anything (`scripts/testDatabaseGuard.js`). The script never
drops or empties a database, and `create` never touches one that already
exists; the tests only add rows (new
businesses with a random tag). Drop the test database yourself when you no
longer need it. To use a different server, set `TEST_DATABASE_URL` (the
same rules apply).

### Smoke test on a running server (e.g. staging)

After deploying, check accounts and login sessions end to end on the real
server, with an admin account:

```bash
SMOKE_BASE_URL=https://your-staging-url \
SMOKE_ADMIN_EMAIL=admin@example.com SMOKE_ADMIN_PASSWORD=... \
npm run smoke:auth
```

As the admin it creates a throwaway user (`smoke-<time>@example.com`) and
checks: no public sign-up, the temporary-password flow, login, the 15-minute
token, refresh rotation, reuse detection, logout, role change, forced password
reset, and deactivation. It prints PASS/FAIL for each check and exits with
code 1 if any fail. It takes about a minute, because it waits out the login
rate limit once. The throwaway user is left **deactivated** (the API has no
delete). Run `npm run db:migrate` and `npm run db:seed` on the server first.

To check exact money (after the `money_decimal_12_2` migration), with the
same variables:

```bash
SMOKE_BASE_URL=https://your-staging-url \
SMOKE_ADMIN_EMAIL=admin@example.com SMOKE_ADMIN_PASSWORD=... \
npm run smoke:money
```

It creates a throwaway category and product priced `0.10` / `19.99`, checks
the prices come back as `"0.10"` / `"19.99"`, that `1.005` is refused, that
a purchase of 3 × 0.10 + 1 × 0.20 totals exactly `"0.50"` (needs one
existing supplier, otherwise skipped), and that report and dashboard totals
are 2-decimal strings. Afterwards it voids the purchase (which takes its
stock back out) and retires the product and category. It records no sale,
because sales cannot be deleted.

**If the money migration stops** with `Money migration stopped, these
values would not fit DECIMAL(12,2) exactly: …` (Prisma error `P3018`),
nothing was changed. The message lists each row (for example
`Expense 12 amount`). To recover:

1. Fix those values by hand, e.g. set the expense to the 2-decimal amount on
   its receipt.
2. Tell Prisma the failed attempt changed nothing:
   `npx prisma migrate resolve --rolled-back 20261207100000_money_decimal_12_2`
3. Run `npm run db:migrate` again.

To check the database rules (after the `consistent_schema` migration), with
the same variables:

```bash
SMOKE_BASE_URL=https://your-staging-url \
SMOKE_ADMIN_EMAIL=admin@example.com SMOKE_ADMIN_PASSWORD=... \
npm run smoke:schema
```

It creates a throwaway category and checks it got a `created_at`, that the
same name in capitals is refused (409), and that every supplier, user and
sale has its dates. It records a purchase (needs one existing supplier,
otherwise skipped) and checks it comes back with `purchase_date`, and that
taking out more stock than there is gets 409. It creates and edits an
expense to check `updatedAt` moves. Afterwards it deletes the purchase and
the expense, and retires the product and category.

**If the schema migration stops** with `Schema migration stopped, these
rows break the new rules: …` (Prisma error `P3018`), nothing was changed.
The message lists each row, for example `product 39 name is empty` or
`Inventory 7 quantity is -2`. To recover:

1. Fix those rows by hand (give the product a name, correct the stock, …).
2. `npx prisma migrate resolve --rolled-back 20261207120000_consistent_schema`
3. Run `npm run db:migrate` again.

Duplicate category names do not stop it: the extras are renamed
`<name> (duplicate #<id>)` and listed in a notice. Rename them afterwards if
you like.

To check that stock is never oversold (after the
`inventory_quantity_not_negative` migration), with the same variables:

```bash
SMOKE_BASE_URL=https://your-staging-url \
SMOKE_ADMIN_EMAIL=admin@example.com SMOKE_ADMIN_PASSWORD=... \
npm run smoke:stock
```

It creates a throwaway category and product, stocks in 10 units, and fires
20 stock-outs of 1 unit at the same time: exactly 10 must succeed, 10 must
get 409, and the stock must end at 0. Add `SMOKE_ALLOW_SALES=1` to do the
same with 20 parallel **sales**; it is off by default because sales cannot
be deleted (the product is priced 0, so revenue does not change). Afterwards
the product and category are retired. Exits with code 1 if a check fails.

**If the stock migration stops** with `Stock migration stopped, these
products have negative stock: …` (Prisma error `P3018`), nothing was
changed. Correct those stock levels by hand, then run
`npx prisma migrate resolve --rolled-back 20261208090000_inventory_quantity_not_negative`
and `npm run db:migrate` again. On a database that already has the
`consistent_schema` migration, this migration finds the existing
`inventory_quantity_check` and adds nothing.

To check that sales keep their cost (after the `sale_items_unit_cost`
migration), with the same variables:

```bash
SMOKE_BASE_URL=https://your-staging-url \
SMOKE_ADMIN_EMAIL=admin@example.com SMOKE_ADMIN_PASSWORD=... \
SMOKE_ALLOW_SALES=1 npm run smoke:sale-cost
```

`SMOKE_ALLOW_SALES=1` is required because it records **one sale**, and sales
cannot be deleted. It uses a throwaway product priced 0 (revenue does not
change) with a cost of 1 (the cost of goods sold goes up by 3). It checks
that a sale with the same product on two lines and fake client prices is
saved as one line of 3 with the server's total, that the line keeps
`unit_cost` 1 after the product's cost changes to 5, that the profit report
has the new fields, and that a retired product cannot be sold. Afterwards
the product and category are retired.

To check voids and returns (after the `void_and_partial_returns`
migration), with the same variables:

```bash
SMOKE_BASE_URL=https://your-staging-url \
SMOKE_ADMIN_EMAIL=admin@example.com SMOKE_ADMIN_PASSWORD=... \
SMOKE_ALLOW_WRITES=1 npm run smoke:void
```

`SMOKE_ALLOW_WRITES=1` is required because the script records one
purchase, one sale and one return, which can never be deleted. They end up
voided, and the throwaway product costs and sells for 0, so revenue and
stock totals do not change. A throwaway supplier is left behind. It checks
that the purchase cannot be voided while part of its stock is sold, that a
partial return puts stock back and over-returning is 409, that **two voids
of the same sale sent at the same moment** give exactly one 200 and one
409 (stock goes back once), that DELETE is 405 and a money edit is 400,
that every stock change left a matching movement, and that revenue is
unchanged.

To check the audit log (after the `audit_logs` migration), with the same
variables:

```bash
SMOKE_BASE_URL=https://your-staging-url \
SMOKE_ADMIN_EMAIL=admin@example.com SMOKE_ADMIN_PASSWORD=... \
SMOKE_ALLOW_WRITES=1 npm run smoke:audit
```

`SMOKE_ALLOW_WRITES=1` is required because the audit rows it causes can
never be deleted. It creates a throwaway product, changes its price, moves 3
units in and back out, retires it, and records, edits and deletes one
expense (no sale or purchase, so revenue and stock totals do not change).
It checks that each action left exactly one row, as the admin, with the
exact before and after values (the price change shows only the price), a
timestamp and an IP; that the actor, action, entity, entity id, date and
Kigali-day filters and paging work; that bad filters are 400; and that
writing to or deleting from the log is 405. If every row's IP is the
proxy's address, set `TRUST_PROXY` (see [Audit log](#audit-log-who-changed-what-and-when)).

To check paginated lists (after the `list_filter_indexes` migration), with
the same variables:

```bash
SMOKE_BASE_URL=https://your-staging-url \
SMOKE_ADMIN_EMAIL=admin@example.com SMOKE_ADMIN_PASSWORD=... \
npm run smoke:lists
```

It is **read-only** (nothing is created or changed), so it needs no
`SMOKE_ALLOW_WRITES`. On every list it checks the `{ data, meta }` shape and
the default page of 20, that page 2 is a different row than page 1, that
`limit=100` works and `limit=101`, `page=0`, an unknown `sort` and a bad
`order` are 400, that `asc` and `desc` really order the rows, that a
one-day date range returns only that Kigali day, and that product search,
category and active filters return only matching products. It prints how
long each first page took.

## Code quality

- **ESLint** finds likely bugs (unused variables, `==` instead of `===`).
- **Prettier** keeps formatting the same everywhere, so reviews can focus
  on logic.
- **Husky + lint-staged** run both on the files you commit. If ESLint finds
  an error the commit is stopped, so fix it and commit again.

Run `npm run lint` before you open a pull request. It fails on any warning,
and on `console.log` in `src/` (use `console.info`, `console.warn` or
`console.error` for real server logs).

### Continuous integration (CI)

GitHub Actions (`.github/workflows/ci.yml`) runs two jobs on Node 20, 22 and
24 for every pull request and every push to `develop` and `main`:

- **Lint and test:** `npm ci`, `npm run lint`, `npm test` (fake database).
- **Fresh database setup:** starts a throwaway PostgreSQL, then does what a
  new developer does: `npm ci`, `npm run lint`, `npm run db:migrate` (creates
  the database and applies every migration), `npm run db:seed`, checks the
  result with `npm run db:check-seed`, seeds **again** and fails if anything
  changed, then runs `npm test` including the real-PostgreSQL seed tests. It
  uses CI-only credentials and a one-time admin password hidden in the logs.

The results show on the pull request; merge only when all checks are green.

## Contributing

1. Pick an issue from the [project board](https://github.com/users/M-viviane/projects/2).
2. Branch from `develop`: `git switch develop && git pull && git switch -c fix/bt-0xx-short-name`
3. Make the change, add or update tests, then run `npm test` and `npm run lint`.
4. Push and open a pull request **into `develop`** (not `main`). Do not push
   to `develop` directly: the pull request is where the review and CI happen.
5. Merge after a teammate has approved it and CI is green.
6. Pull requests into `develop` do not close issues automatically, so close
   the issue by hand after the merge.

## License

ISC
