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
npm install
```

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

### 4. Set up the database

```bash
npm run db:migrate   # create the tables
npm run db:seed      # add the ADMIN, MANAGER and STAFF roles
```

The seed is safe to run more than once. Sign-up needs the `STAFF` role, so
run it before registering users.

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

Everyone who registers gets the **STAFF** role. To make the first admin,
register normally, then change that user's role in the database:

```sql
UPDATE users
SET role_id = (SELECT id FROM roles WHERE name = 'ADMIN')
WHERE email = 'you@example.com';
```

Log in again afterwards so your new token carries the ADMIN role.

## npm scripts

| Script                   | What it does                                                 |
| ------------------------ | ------------------------------------------------------------ |
| `npm start`              | Start the server                                             |
| `npm run dev`            | Start with nodemon (auto-restart)                            |
| `npm test`               | Run all tests                                                |
| `npm run lint`           | Check code with ESLint and formatting with Prettier          |
| `npm run lint:fix`       | Fix what ESLint and Prettier can fix                         |
| `npm run format`         | Format all files with Prettier                               |
| `npm run db:migrate`     | Apply database migrations (`prisma migrate deploy`)          |
| `npm run db:migrate:dev` | Create a new migration after changing `prisma/schema.prisma` |
| `npm run db:seed`        | Add the roles the app needs                                  |
| `npm run smoke:void`     | Smoke-test voids and returns on a running server (see below) |

## Using the API

### Log in

```bash
# 1. Register (new users get the STAFF role; password: 8+ characters)
curl -X POST http://localhost:5000/api/auth/register \
  -H "Content-Type: application/json" \
  -d '{"name":"Ama","email":"ama@example.com","password":"a-good-password"}'

# 2. Log in to get a token
curl -X POST http://localhost:5000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"ama@example.com","password":"a-good-password"}'
# {"data":{"user":{...},"token":"eyJ..."}}
```

Send the token on every other request. It is valid for **1 day**.

```bash
curl http://localhost:5000/api/products \
  -H "Authorization: Bearer eyJ..."
```

Without a valid token you get **401**. With a role that is not allowed you
get **403**.

### Record a sale

The seller is taken from the token, not from the request body.

```bash
curl -X POST http://localhost:5000/api/sales \
  -H "Authorization: Bearer eyJ..." \
  -H "Content-Type: application/json" \
  -d '{"items":[{"productId":1,"quantity":2}]}'
```

### Endpoints and who can call them

"Everyone" means any logged-in user with the ADMIN, MANAGER or STAFF role.

| Method | Path                                          | Who can call it    |
| ------ | --------------------------------------------- | ------------------ |
| GET    | `/api/healthroutes`                           | Public             |
| POST   | `/api/auth/register`                          | Public             |
| POST   | `/api/auth/login`                             | Public             |
| GET    | `/api/auth/profile`                           | Any logged-in user |
| GET    | `/api/products`                               | Everyone           |
| GET    | `/api/products/:id`                           | Everyone           |
| POST   | `/api/products`                               | ADMIN, MANAGER     |
| PUT    | `/api/products/:id`                           | ADMIN, MANAGER     |
| DELETE | `/api/products/:id`                           | ADMIN              |
| PATCH  | `/api/products/:id/restore`                   | ADMIN              |
| GET    | `/api/inventory`                              | Everyone           |
| GET    | `/api/inventory/product/:productId`           | Everyone           |
| GET    | `/api/inventory/movements`                    | Everyone           |
| GET    | `/api/inventory/movements/product/:productId` | Everyone           |
| POST   | `/api/inventory/stock-in`                     | ADMIN, MANAGER     |
| POST   | `/api/inventory/stock-out`                    | ADMIN, MANAGER     |
| GET    | `/api/suppliers`                              | Everyone           |
| GET    | `/api/suppliers/:id`                          | Everyone           |
| POST   | `/api/suppliers`                              | ADMIN, MANAGER     |
| GET    | `/api/category`                               | ADMIN, MANAGER     |
| GET    | `/api/category/:id`                           | ADMIN, MANAGER     |
| POST   | `/api/category`                               | ADMIN, MANAGER     |
| PUT    | `/api/category/:id`                           | ADMIN, MANAGER     |
| DELETE | `/api/category/:id`                           | ADMIN              |
| GET    | `/api/purchase`                               | Everyone           |
| GET    | `/api/purchase/:id`                           | Everyone           |
| POST   | `/api/purchase`                               | ADMIN, MANAGER     |
| PUT    | `/api/purchase/:id` (supplier and user only)  | ADMIN, MANAGER     |
| POST   | `/api/purchase/:id/void`                      | ADMIN, MANAGER     |
| GET    | `/api/sales`                                  | Everyone           |
| GET    | `/api/sales/:id`                              | Everyone           |
| POST   | `/api/sales`                                  | Everyone           |
| POST   | `/api/sales/:id/void`                         | ADMIN, MANAGER     |
| POST   | `/api/sales/:id/returns`                      | ADMIN, MANAGER     |
| GET    | `/api/expenses`                               | ADMIN, MANAGER     |
| GET    | `/api/expenses/:id`                           | ADMIN, MANAGER     |
| POST   | `/api/expenses`                               | ADMIN, MANAGER     |
| PUT    | `/api/expenses/:id`                           | ADMIN, MANAGER     |
| DELETE | `/api/expenses/:id`                           | ADMIN              |
| GET    | `/api/reports/sales-summary`                  | ADMIN, MANAGER     |
| GET    | `/api/reports/expense-summary`                | ADMIN, MANAGER     |
| GET    | `/api/reports/revenue`                        | ADMIN, MANAGER     |
| GET    | `/api/reports/profit`                         | ADMIN, MANAGER     |
| GET    | `/api/dashboard`                              | ADMIN, MANAGER     |
| GET    | `/api/users`                                  | ADMIN              |
| GET    | `/api/users/:id`                              | ADMIN              |
| GET    | `/api/admin/users`                            | ADMIN              |

A test (`test/authCoverage.test.js`) checks that every route except the three
public ones needs a login. If you add a route without `authMiddleware`, the
tests fail.

### Retired products

Deleting a product does not remove it. It is **retired** (`isActive = false`),
so past sales and purchases still point to it.

- Retired products are hidden from product lists, and from `GET /:id` for
  everyone except ADMIN.
- They cannot be edited, sold, purchased or stocked in (**409**). Stock-out
  is still allowed, to write off what is left.
- An ADMIN can bring one back with `PATCH /api/products/:id/restore`.

Categories work the same way: `DELETE /api/category/:id` retires one
(`isActive = false`) and keeps the row. A retired category answers **404**
to `GET`, `PUT` and `DELETE`. Category responses list only active products.

### Correcting mistakes: voids and returns

Sales and purchases are **never deleted or edited in ways that change
money**. A mistake is corrected with a visible reversal, so the books always
balance and the history stays complete.

Every sale and purchase has a `status`:

| Field         | Meaning                                                        |
| ------------- | -------------------------------------------------------------- |
| `status`      | `COMPLETED` (normal) or `VOIDED` (cancelled, kept for history) |
| `voided_by`   | Id of the user who voided it (taken from the token)            |
| `voided_at`   | When it was voided                                             |
| `void_reason` | Why (3–500 characters)                                         |

The database refuses a `VOIDED` row without all three details, and a
`COMPLETED` row with any of them.

**Void a sale or a purchase** (ADMIN, MANAGER):

```bash
curl -X POST http://localhost:5000/api/sales/12/void \
  -H "Authorization: Bearer eyJ..." -H "Content-Type: application/json" \
  -d '{"reason":"Rang up the wrong customer"}'
```

`POST /api/purchase/:id/void` works the same way. In **one transaction**:

- **Sale:** every unit still with the customer goes back into stock with an
  `IN` movement (reference `SALE-<id>-VOID`). Units already returned are not
  added twice.
- **Purchase:** the stock it added is taken back out with an `OUT` movement
  per product (reference `PURCHASE-<id>-VOID`). If some of that stock has
  already been sold, the void is refused with **409** (`details` gives
  `productId`, `needed` and `inStock`) and nothing changes.
- Voiding twice is **409**. A voided purchase cannot be edited (**409**), and
  a voided sale cannot take returns (**409**).
- Voided records stay in `GET` lists with their status. Reports and the
  dashboard leave them out.

**Partial return of a sale** (ADMIN, MANAGER): some units come back, and the
sale stays `COMPLETED`.

```bash
curl -X POST http://localhost:5000/api/sales/12/returns \
  -H "Authorization: Bearer eyJ..." -H "Content-Type: application/json" \
  -d '{"reason":"Damaged in the box","items":[{"saleItemId":31,"quantity":1}]}'
```

- Lines are named by **sale line id** (`sale_items[].id` from
  `GET /api/sales/:id`), because one sale can hold the same product twice.
- The refund is the quantity times the price the line was sold at. Prices
  sent by the client are ignored.
- You cannot return more than is left on a line, counting earlier returns
  (**409**). A line from another sale is **404**.
- The units go back into stock with `IN` movements (reference
  `SALE-<id>-RETURN-<returnId>`). Each line's `returned_quantity` goes up,
  and the return appears under `sale_returns` on the sale.

**Purchases:** `DELETE /api/purchase/:id` answers **405** and points to
`/void`. `PUT /api/purchase/:id` can change only `supplierId` and `userId`.
Any other field (items, quantities, costs, totals, status) is refused with
**400**. To fix an amount, void the purchase and record a new one.

**Reports:** revenue counts only `COMPLETED` sales, minus the refunds of
their returns. `GET /api/reports/revenue` and `/profit` return `revenue`
(net), `grossSales` and `returns`. `/sales-summary` adds `totalReturns` and
`netSales`, and each day adds `numberOfReturns`, `returnedAmount` and
`netAmount`. Returns are counted on the day they happen. The dashboard's
`totalSales` and `totalRevenue` follow the same rules.

**For developers:** voids and returns lock the sale or purchase row
(`SELECT ... FOR UPDATE`, in `src/services/recordLocks.js`) before they read
it. Two at once on the same record therefore run one after the other, and
stock is never reversed twice. Use `getNetRevenue()` from
`src/services/salesTotals.js` for any new revenue figure.

### Responses and errors

A successful response puts the result under `data`:

```json
{ "data": { "id": 1, "name": "Soap", "sku": "SOAP-1" } }
```

A failed response always has the same shape:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Validation failed",
    "details": [
      { "location": "body", "field": "selling_price", "message": "Selling price cannot be negative" }
    ]
  }
}
```

| Status | `code`             | When                                                       |
| ------ | ------------------ | ---------------------------------------------------------- |
| 400    | `VALIDATION_ERROR` | Invalid body (checked with Zod), invalid JSON or invalid id |
| 401    | `UNAUTHORIZED`     | Missing, invalid or expired token; wrong email or password |
| 403    | `FORBIDDEN`        | Your role is not allowed                                   |
| 404    | `NOT_FOUND`        | Record or route does not exist (also Prisma `P2025`)       |
| 405    | `METHOD_NOT_ALLOWED` | `DELETE` on a purchase or sale (void it instead)         |
| 409    | `CONFLICT`         | Duplicate value (Prisma `P2002`, e.g. email or SKU), retired product, not enough stock, already voided, nothing left to return |
| 500    | `INTERNAL_ERROR`   | Unexpected error; the message is always generic            |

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
  `role` on register and `userId` on a sale are ignored, not saved.
  The exception is `PUT /api/purchase/:id`: a field it cannot change gets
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
  productController.updateProduct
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

| Protection        | What it does                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------------ |
| Security headers  | [helmet](https://helmetjs.github.io/): `nosniff`, no framing, HSTS, CSP, no `X-Powered-By`       |
| CORS              | Only websites in `CORS_ORIGINS` can call the API from a browser                                  |
| Body size         | JSON bodies over **100kb** get **413** `PAYLOAD_TOO_LARGE`                                       |
| Login rate limit  | **5 attempts per minute per IP + email** on `POST /api/auth/login`, then **429**                 |
| API rate limit    | **300 requests per 15 minutes per IP** for the whole API (health check excluded), then **429**   |

A rate-limited response looks like every other error, and says when to retry:

```
HTTP/1.1 429 Too Many Requests
Retry-After: 52
RateLimit-Policy: "5-in-1min"; q=5; w=60
{ "error": { "code": "TOO_MANY_REQUESTS", "message": "Too many login attempts. Please wait a minute and try again.", "details": null } }
```

Settings (in `.env`, checked at startup; a bad value stops the app):

| Variable                     | Default  | Notes                                                                                   |
| ---------------------------- | -------- | --------------------------------------------------------------------------------------- |
| `CORS_ORIGINS`               | none     | Comma-separated full URLs, e.g. `https://app.example.com`. **Required in production.**  |
| `TRUST_PROXY`                | `false`  | Number of proxies in front of the app. `1` on most hosts (Render, Railway, Heroku, Fly.io). `true` is refused, because it lets clients fake their IP. |
| `LOGIN_RATE_LIMIT_MAX`       | `5`      | Login attempts per window, per IP + email                                               |
| `LOGIN_RATE_LIMIT_WINDOW_MS` | `60000`  | 1 minute                                                                                |
| `API_RATE_LIMIT_MAX`         | `300`    | Requests per window, per IP                                                             |
| `API_RATE_LIMIT_WINDOW_MS`   | `900000` | 15 minutes                                                                              |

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
  schema.prisma       database tables
  migrations/         database changes, in order (generated, do not edit)
  seed.js             adds the roles (npm run db:seed)
src/
  server.js           checks the config, then starts the server
  app.js              Express app: middleware and routes (no port, so tests can load it)
  config/             env.js (config check), security.js (CORS, proxy, rate limits) and prisma.js (database client)
  routes/             URLs, plus which login and roles each one needs
  middleware/         authMiddleware (login), roleMiddleware (roles), validator, errorHandler, security
  controllers/        read the request, send the response
  services/           business rules and database work
  validators/         Zod schemas for request params, query and bodies (one file per resource)
  utils/              helpers (JWT, AppError classes)
test/                 automated tests (*.test.js)
scripts/              smoke tests to run against a real server (staging)
```

A request goes: **route → middleware → controller → service → database**.

## Testing

```bash
npm test
```

The tests use a **fake database**, so they never touch real data and do not
need PostgreSQL or a `.env` file. They run on Node 20.19+ and Node 24.

### Smoke test on staging

After deploying and running `npm run db:migrate`, check voids and returns
against the real server:

```bash
SMOKE_BASE_URL=https://staging.example.com \
SMOKE_ADMIN_EMAIL=admin@example.com SMOKE_ADMIN_PASSWORD=... \
SMOKE_ALLOW_WRITES=1 npm run smoke:void
```

You can give `SMOKE_TOKEN` (an ADMIN token) instead of the email and
password. `SMOKE_ALLOW_WRITES=1` is required because the script records one
purchase, one sale and one return, which can never be deleted. They end up
voided, and the throwaway product costs and sells for 0, so revenue and
stock totals do not change. A throwaway supplier is left behind. The script
also sends **two voids of the same sale at the same moment** and checks
that exactly one succeeds. It prints PASS/FAIL per check and exits 1 if any
check fails.

## Code quality

- **ESLint** finds likely bugs (unused variables, `==` instead of `===`).
- **Prettier** keeps formatting the same everywhere, so reviews can focus
  on logic.
- **Husky + lint-staged** run both on the files you commit. If ESLint finds
  an error the commit is stopped, so fix it and commit again.

Run `npm run lint` before you open a pull request.

## Contributing

1. Pick an issue from the [project board](https://github.com/users/M-viviane/projects/2).
2. Branch from `develop`: `git switch develop && git pull && git switch -c fix/bt-0xx-short-name`
3. Make the change, add or update tests, then run `npm test` and `npm run lint`.
4. Push and open a pull request **into `develop`** (not `main`).
5. Pull requests into `develop` do not close issues automatically, so close
   the issue by hand after the merge.

## License

ISC
