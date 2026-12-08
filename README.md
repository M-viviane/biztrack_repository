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
| `npm run smoke:sale-cost` | Check on a running server that sales keep their cost (see Testing) |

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
{ "sale_id": 12, "product_id": 1, "quantity": 3, "unit_price": "500", "total_price": "1500", "unit_cost": "300" }
```

`GET /api/reports/profit` uses those saved costs:

| Field                   | Meaning                                                                 |
| ----------------------- | ----------------------------------------------------------------------- |
| `revenue`               | Sum of all sale totals (unchanged)                                      |
| `totalExpenses`         | Sum of all expenses (unchanged)                                         |
| `profit`                | `revenue - totalExpenses` (unchanged)                                   |
| `costOfGoodsSold`       | Sum of `quantity × unit_cost` over sale lines with a known cost (new)   |
| `grossProfit`           | `revenue - costOfGoodsSold` (new)                                       |
| `salesLinesWithoutCost` | Sale lines with no saved cost, left out of `costOfGoodsSold` (new)      |

**For developers:** a sale loads all its products with one
`findMany({ where: { id: { in: [...] } } })`. Do not look products up one
by one in a loop.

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
| PUT    | `/api/purchase/:id`                           | ADMIN, MANAGER     |
| DELETE | `/api/purchase/:id`                           | ADMIN              |
| GET    | `/api/sales`                                  | Everyone           |
| GET    | `/api/sales/:id`                              | Everyone           |
| POST   | `/api/sales`                                  | Everyone           |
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
| 409    | `CONFLICT`         | Duplicate value (Prisma `P2002`, e.g. email or SKU), retired product, not enough stock |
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
scripts/              smoke-sale-cost.js: smoke test against a running server
test/                 automated tests (*.test.js)
```

A request goes: **route → middleware → controller → service → database**.

## Testing

```bash
npm test
```

The tests use a **fake database**, so they never touch real data and do not
need PostgreSQL or a `.env` file. They run on Node 20.19+ and Node 24.

### Smoke test on a running server (e.g. staging)

After `npm run db:migrate`, with an ADMIN account:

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
