// Smoke test: the audit log records who changed what, and when. Run against
// a REAL running server (staging, or a local one) AFTER `npm run db:migrate`.
// It only uses the HTTP API.
//
//   SMOKE_BASE_URL=https://staging.example.com \
//   SMOKE_ADMIN_EMAIL=admin@example.com SMOKE_ADMIN_PASSWORD=... \
//   SMOKE_ALLOW_WRITES=1 npm run smoke:audit
//
// Instead of the email/password you can give SMOKE_TOKEN (an ADMIN token).
//
// SMOKE_ALLOW_WRITES=1 is required. It creates a throwaway category and
// product (both retired at the end), moves 3 units in and back out (stock
// ends where it started), and records one expense that it deletes again.
// No sale or purchase is made, so revenue and profit do not change. The
// audit rows it causes stay: they are append-only by design.
//
// What it checks:
// - creating a product, changing its price, retiring it, a stock-in, a
//   stock-out and an expense create / update / delete each leave ONE audit
//   row, as the logged-in admin, with the exact before and after values
// - the filters (actor, action, entity, entity id, date range) and paging
// - bad filters are 400; POST / PUT / DELETE on the audit log are 405
// Exits 1 if a check fails.

const baseUrl = (process.env.SMOKE_BASE_URL || "").replace(/\/+$/, "");
if (!baseUrl) {
  console.error("Set SMOKE_BASE_URL, e.g. SMOKE_BASE_URL=https://staging.example.com");
  process.exit(2);
}
if (process.env.SMOKE_ALLOW_WRITES !== "1") {
  console.error(
    "Set SMOKE_ALLOW_WRITES=1: this creates a throwaway product and expense, and audit rows that cannot be deleted."
  );
  process.exit(2);
}

const stamp = Date.now();
const results = [];

const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.info(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  (${detail})`}`);
};

const call = async (method, path, { token, body } = {}) => {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text.slice(0, 200) };
  }
  return { status: res.status, body: json };
};

const getToken = async () => {
  if (process.env.SMOKE_TOKEN) return process.env.SMOKE_TOKEN;
  const { SMOKE_ADMIN_EMAIL, SMOKE_ADMIN_PASSWORD } = process.env;
  if (!SMOKE_ADMIN_EMAIL || !SMOKE_ADMIN_PASSWORD) return null;
  const res = await call("POST", "/auth/login", {
    body: { email: SMOKE_ADMIN_EMAIL, password: SMOKE_ADMIN_PASSWORD },
  });
  return res.status === 200 ? res.body.data.accessToken : null;
};

const show = (value) => JSON.stringify(value);
const dataOf = (res) => (res.body && res.body.data) || {};

// Kigali day of "now" (the API's date filters use Kigali days).
const kigaliToday = () =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Kigali",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());

const main = async () => {
  const token = await getToken();
  if (!token) {
    console.error("Give SMOKE_TOKEN, or SMOKE_ADMIN_EMAIL and SMOKE_ADMIN_PASSWORD for an ADMIN");
    process.exit(2);
  }

  const me = dataOf(await call("GET", "/auth/profile", { token }));
  const logsFor = async (query) => {
    const res = await call("GET", `/audit-logs?${query}`, { token });
    return { status: res.status, logs: dataOf(res).logs || [], pagination: dataOf(res).pagination };
  };
  const startedAt = new Date().toISOString();

  let categoryId;
  let productId;

  try {
    const list = await call("GET", "/audit-logs?pageSize=1", { token });
    check(
      "ADMIN can read the audit log",
      list.status === 200 && Array.isArray(dataOf(list).logs) && Boolean(dataOf(list).pagination),
      show(list.body)
    );

    // ---- Product: create, price change, stock in/out, retire -------------------
    const category = await call("POST", "/category", { token, body: { name: `Smoke audit ${stamp}` } });
    categoryId = dataOf(category).id;
    if (!categoryId) return check("create a throwaway category", false, show(category.body));

    const product = await call("POST", "/products", {
      token,
      body: {
        name: `Smoke audit ${stamp}`,
        sku: `SMOKE-AUDIT-${stamp}`,
        category_id: categoryId,
        cost_price: "1.00",
        selling_price: "2.00",
      },
    });
    productId = dataOf(product).id;
    check("create a throwaway product", product.status === 201, show(product.body));
    if (!productId) return;

    const price = await call("PUT", `/products/${productId}`, { token, body: { selling_price: "2.50" } });
    check("change its price", price.status === 200, show(price.body));

    const stockIn = await call("POST", "/inventory/stock-in", {
      token,
      body: { productId, quantity: 3, reference: "Smoke audit" },
    });
    const stockOut = await call("POST", "/inventory/stock-out", {
      token,
      body: { productId, quantity: 3, reference: "Smoke audit" },
    });
    check("stock in 3, then out 3", stockIn.status === 201 && stockOut.status === 200, show([stockIn.body, stockOut.body]));

    const retire = await call("DELETE", `/products/${productId}`, { token });
    check("retire the product", retire.status === 200, show(retire.body));

    const productLogs = await logsFor(`entity=PRODUCT&entityId=${productId}`);
    const [retired, priceChange, created] = productLogs.logs;
    check(
      "the product has 3 audit rows, newest first, by me",
      productLogs.status === 200 &&
        productLogs.logs.length === 3 &&
        productLogs.logs.every((log) => log.actor_id === me.id && log.actor && log.actor.id === me.id),
      show(productLogs)
    );
    check(
      "CREATE has no before and the new prices",
      created && created.action === "CREATE" && created.before === null &&
        created.after.selling_price === "2.00" && created.after.cost_price === "1.00",
      show(created)
    );
    check(
      "the price change shows only the price, before and after",
      priceChange && priceChange.action === "UPDATE" &&
        show(priceChange.before) === show({ selling_price: "2.00" }) &&
        show(priceChange.after) === show({ selling_price: "2.50" }),
      show(priceChange)
    );
    check(
      "retiring shows isActive true -> false",
      retired && show(retired.before) === show({ isActive: true }) && show(retired.after) === show({ isActive: false }),
      show(retired)
    );
    check(
      "every row has a timestamp and the request IP",
      productLogs.logs.every((log) => !Number.isNaN(Date.parse(log.timestamp)) && typeof log.ip === "string"),
      show(productLogs.logs.map((log) => [log.timestamp, log.ip]))
    );

    const stockLogs = await logsFor(`entity=INVENTORY&entityId=${productId}`);
    const [out, inn] = stockLogs.logs;
    check(
      "stock-in and stock-out each left a row with the quantity before and after",
      stockLogs.logs.length === 2 &&
        inn.before.quantity + 3 === inn.after.quantity && inn.after.movement.type === "IN" &&
        out.before.quantity - 3 === out.after.quantity && out.after.movement.type === "OUT",
      show(stockLogs.logs)
    );

    // ---- Expense: create, update, delete ---------------------------------------
    const expense = await call("POST", "/expenses", {
      token,
      body: { title: `Smoke audit ${stamp}`, category: "OTHER", amount: "1.00" },
    });
    const expenseId = dataOf(expense).id;
    const update = await call("PUT", `/expenses/${expenseId}`, { token, body: { amount: "1.50" } });
    const del = await call("DELETE", `/expenses/${expenseId}`, { token });
    check(
      "record, change and delete an expense",
      expense.status === 201 && update.status === 200 && del.status === 200,
      show([expense.body, update.body, del.body])
    );

    const deleted = await logsFor(`action=DELETE&entity=EXPENSE&entityId=${expenseId}`);
    check(
      "the deleted expense is kept in its DELETE row",
      deleted.logs.length === 1 &&
        deleted.logs[0].before.amount === "1.50" &&
        deleted.logs[0].before.title === `Smoke audit ${stamp}` &&
        deleted.logs[0].after === null,
      show(deleted.logs)
    );

    // ---- Filters and paging -----------------------------------------------------
    const mine = await logsFor(`actorId=${me.id}&from=${encodeURIComponent(startedAt)}&pageSize=100`);
    check(
      "actor + date-time filter finds the 8 rows made by this run",
      mine.logs.filter((log) => [productId, expenseId].includes(log.entity_id)).length === 8,
      show(mine.logs.map((log) => [log.action, log.entity, log.entity_id]))
    );

    const today = kigaliToday();
    const todays = await logsFor(`entity=PRODUCT&entityId=${productId}&from=${today}&to=${today}`);
    check("a Kigali-day filter for today includes them", todays.logs.length === 3, show(todays));

    const paged = await logsFor(`entity=PRODUCT&entityId=${productId}&page=2&pageSize=2`);
    check(
      "paging: page 2 of 2 has the oldest row",
      paged.logs.length === 1 &&
        paged.logs[0].action === "CREATE" &&
        paged.pagination.total === 3 &&
        paged.pagination.totalPages === 2,
      show(paged)
    );

    // ---- Refused --------------------------------------------------------------------
    const bad = await call("GET", "/audit-logs?entityId=1", { token });
    check("entityId without entity is 400", bad.status === 400, show(bad.body));

    const badRange = await call("GET", "/audit-logs?from=2026-12-05&to=2026-12-01", { token });
    check("a range that ends before it starts is 400", badRange.status === 400, show(badRange.body));

    const post = await call("POST", "/audit-logs", { token, body: { action: "CREATE" } });
    const remove = await call("DELETE", `/audit-logs/${created ? created.id : 1}`, { token });
    check("the log cannot be written or deleted (405)", post.status === 405 && remove.status === 405, show([post.body, remove.body]));
  } finally {
    if (productId) {
      // Already retired above unless a step failed before that.
      await call("DELETE", `/products/${productId}`, { token });
    }
    if (categoryId) {
      const res = await call("DELETE", `/category/${categoryId}`, { token });
      check("clean-up: retire the category", res.status === 200, show(res.body));
    }
  }
};

main()
  .catch((error) => {
    check("smoke test ran to the end", false, error.message);
  })
  .finally(() => {
    const failed = results.filter((r) => !r.ok).length;
    console.info(`\n${results.length - failed} passed, ${failed} failed`);
    process.exitCode = failed > 0 ? 1 : 0;
  });
