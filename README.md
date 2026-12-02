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

The new role applies on the user's next request: roles are read from the
database on every request, not from the token.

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
| `npm run smoke:sessions` | Smoke-test login sessions on a running server (see Testing)  |

## Using the API

### Log in

```bash
# 1. Register (new users get the STAFF role; password: 8+ characters)
curl -X POST http://localhost:5000/api/auth/register \
  -H "Content-Type: application/json" \
  -d '{"name":"Ama","email":"ama@example.com","password":"a-good-password"}'

# 2. Log in to get an access token and a refresh token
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

| Token         | Lifetime                                                   | Stored                                                         |
| ------------- | ---------------------------------------------------------- | -------------------------------------------------------------- |
| Access token  | 15 minutes                                                 | By the client only. A JWT with just `sub` (user id) and `tokenVersion` |
| Refresh token | 7 days, renewed on each use (`REFRESH_TOKEN_TTL_DAYS`)     | By the client; the database keeps only a SHA-256 hash (`refresh_tokens`) |

- **Reuse is detected.** Using a refresh token a second time (for example a
  stolen copy) is refused and ends that whole login, so the thief and the real
  user both have to log in again. The user's other devices stay logged in.
- **The user is checked on every request.** The auth middleware loads the
  user from the database, so a role change applies at once, and a
  deactivated user, or a token issued before their access was revoked, gets
  **401**.
- Passwords are hashed with **bcrypt, cost 12**. Older cost-10 hashes are
  upgraded automatically the next time that user logs in.

### Revoke a user's access (when someone leaves)

```bash
curl -X PATCH http://localhost:5000/api/users/12/deactivate \
  -H "Authorization: Bearer <admin access token>"
```

This takes effect **immediately**, in one transaction: the user is marked
inactive, their `tokenVersion` is raised (so every access token they hold
stops working on their next request), and all their refresh tokens are
revoked. They can no longer log in. Their sales, purchases and stock
movements are kept.

`PATCH /api/users/:id/activate` lets them log in again; their old tokens stay
invalid. An admin cannot deactivate their own account (**409**).

### Record a sale

The seller is taken from the token, not from the request body.

```bash
curl -X POST http://localhost:5000/api/sales \
  -H "Authorization: Bearer eyJ..." \
  -H "Content-Type: application/json" \
  -d '{"items":[{"productId":1,"quantity":2}]}'
```

### Who made each record

Every sale, purchase and stock movement is recorded for the **logged-in
user** (the one in the token). A `userId` sent in the request body is
ignored, so nobody can record something in another person's name.

| Record                                   | Saved as                     | Set from        |
| ---------------------------------------- | ---------------------------- | --------------- |
| Sale (`POST /api/sales`)                 | `sales.user_id`              | the token       |
| Purchase (`POST /api/purchase`)          | `purchases.user_id`          | the token       |
| Stock in / out (`POST /api/inventory/…`) | `inventory_movements.userId` | the token       |
| Stock moved by a sale or purchase        | `inventory_movements.userId` | same as above   |

- `POST /api/purchase` takes `{ "supplierId": 1, "items": [...] }`; it no
  longer needs a `userId`.
- `PUT /api/purchase/:id` can only change the supplier
  (`{ "supplierId": 2 }`). Who recorded the purchase never changes.
- `GET /api/inventory/movements` shows who moved the stock as
  `"user": { "id": 7, "name": "Ama" }`. Movements recorded before this
  feature have `"user": null`.

### Endpoints and who can call them

"Everyone" means any logged-in user with the ADMIN, MANAGER or STAFF role.

| Method | Path                                          | Who can call it    |
| ------ | --------------------------------------------- | ------------------ |
| GET    | `/api/healthroutes`                           | Public             |
| POST   | `/api/auth/register`                          | Public             |
| POST   | `/api/auth/login`                             | Public             |
| POST   | `/api/auth/refresh`                           | Public (refresh token in body) |
| POST   | `/api/auth/logout`                            | Public (refresh token in body) |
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
| PATCH  | `/api/users/:id/deactivate`                   | ADMIN              |
| PATCH  | `/api/users/:id/activate`                     | ADMIN              |
| GET    | `/api/admin/users`                            | ADMIN              |

A test (`test/authCoverage.test.js`) checks that every route except the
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
| 401    | `UNAUTHORIZED`     | Missing, invalid or expired token; wrong email or password; deactivated user; revoked session; used or unknown refresh token |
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
| `REFRESH_TOKEN_TTL_DAYS`     | `7`      | Days a refresh token stays valid if unused (1-90)                                       |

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
```

A request goes: **route → middleware → controller → service → database**.

## Testing

```bash
npm test
```

The tests use a **fake database**, so they never touch real data and do not
need PostgreSQL or a `.env` file. They run on Node 20.19+ and Node 24.

### Smoke test on a running server (e.g. staging)

After deploying, check login sessions end to end on the real server:

```bash
SMOKE_BASE_URL=https://your-staging-url \
SMOKE_ADMIN_EMAIL=admin@example.com SMOKE_ADMIN_PASSWORD=... \
npm run smoke:sessions
```

It registers a throwaway user (`smoke-<time>@example.com`), checks login,
the 15-minute token, refresh rotation, reuse detection, logout, and that an
admin deactivating the user cuts off access at once. It prints PASS/FAIL for
each check and exits with code 1 if any fail. The throwaway user is left
**deactivated** (the API has no delete). Run `npm run db:migrate` on the
server first.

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

GitHub Actions (`.github/workflows/ci.yml`) runs `npm ci`, `npm run lint` and
`npm test` on Node 20, 22 and 24 for every pull request and every push to
`develop` and `main`. The results show on the pull request; merge only when
all checks are green.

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
