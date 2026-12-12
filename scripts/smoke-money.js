// Smoke test for exact money (DECIMAL(12,2)), run against a REAL running
// server (staging, or a local one) AFTER `npm run db:migrate`.
// It only uses the HTTP API. See docs/adr/0001-money-as-decimal.md.
//
//   SMOKE_BASE_URL=https://staging.example.com \
//   SMOKE_ADMIN_EMAIL=admin@example.com SMOKE_ADMIN_PASSWORD=... \
//   npm run smoke:money
//
// Instead of the admin email/password you can give SMOKE_ADMIN_TOKEN.
//
// What it does, as the admin:
// - creates a throwaway category and product priced 0.10 / 19.99 and checks
//   the prices come back as the strings "0.10" and "19.99"
// - checks a price with 3 decimals is refused (400), not rounded
// - records a purchase of 3 x 0.10 + 1 x 0.20 and checks the total is
//   exactly "0.50" (it needs an existing supplier; skipped if there is none)
// - checks report and dashboard totals are 2-decimal strings
// Clean-up: the purchase is voided (purchases are never deleted; voiding
// also takes the stock it added back out), and the product and category
// are retired (the API cannot delete them).
// No sale is recorded: sales cannot be deleted and would change revenue.
// Exits with code 1 if any check fails.

const baseUrl = (process.env.SMOKE_BASE_URL || "").replace(/\/+$/, "");
if (!baseUrl) {
  console.error(
    "Set SMOKE_BASE_URL, e.g. SMOKE_BASE_URL=https://staging.example.com",
  );
  process.exit(2);
}

const MONEY_STRING = /^-?\d+\.\d{2}$/;
const stamp = Date.now();
const results = [];

const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.info(
    `${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  (${detail})`}`,
  );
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

const getAdminToken = async () => {
  if (process.env.SMOKE_ADMIN_TOKEN) return process.env.SMOKE_ADMIN_TOKEN;
  const { SMOKE_ADMIN_EMAIL, SMOKE_ADMIN_PASSWORD } = process.env;
  if (!SMOKE_ADMIN_EMAIL || !SMOKE_ADMIN_PASSWORD) return null;
  const res = await call("POST", "/auth/login", {
    body: { email: SMOKE_ADMIN_EMAIL, password: SMOKE_ADMIN_PASSWORD },
  });
  return res.status === 200 ? res.body.data.accessToken : null;
};

const show = (value) => JSON.stringify(value);

// Every listed field of `data` must be a 2-decimal string.
const checkMoneyFields = (name, data, fields) => {
  const wrong = fields.filter(
    (field) =>
      typeof data?.[field] !== "string" || !MONEY_STRING.test(data[field]),
  );
  check(
    name,
    wrong.length === 0,
    wrong.map((f) => `${f}=${show(data?.[f])}`).join(", "),
  );
};

const main = async () => {
  const token = await getAdminToken();
  if (!token) {
    console.error(
      "Give SMOKE_ADMIN_TOKEN, or SMOKE_ADMIN_EMAIL and SMOKE_ADMIN_PASSWORD for an ADMIN",
    );
    process.exit(2);
  }

  let categoryId;
  let productId;
  let purchaseId;

  try {
    // ---- Product prices --------------------------------------------------
    const category = await call("POST", "/category", {
      token,
      body: { name: `Smoke money ${stamp}` },
    });
    categoryId = category.body?.data?.id;
    check("create a throwaway category", category.status === 201, show(category.body));
    if (!categoryId) return;

    const created = await call("POST", "/products", {
      token,
      body: {
        name: `Smoke money ${stamp}`,
        sku: `SMOKE-MONEY-${stamp}`,
        category_id: categoryId,
        cost_price: 0.1,
        selling_price: "19.99",
      },
    });
    productId = created.body?.data?.id;
    check("create a product with decimal prices", created.status === 201, show(created.body));
    if (!productId) return;

    check(
      'prices come back as "0.10" and "19.99"',
      created.body.data.cost_price === "0.10" &&
        created.body.data.selling_price === "19.99",
      show(created.body.data),
    );

    const fetched = await call("GET", `/products/${productId}`, { token });
    check(
      "the stored prices are exact when read back",
      fetched.body?.data?.cost_price === "0.10" &&
        fetched.body?.data?.selling_price === "19.99",
      show(fetched.body),
    );

    const tooPrecise = await call("PUT", `/products/${productId}`, {
      token,
      body: { selling_price: "1.005" },
    });
    check(
      "a price with 3 decimals is refused with 400",
      tooPrecise.status === 400 &&
        tooPrecise.body?.error?.details?.[0]?.field === "selling_price",
      `${tooPrecise.status} ${show(tooPrecise.body)}`,
    );

    // ---- Purchase totals ---------------------------------------------------
    const suppliers = await call("GET", "/suppliers", { token });
    const supplierId = suppliers.body?.data?.[0]?.id;

    if (!supplierId) {
      console.info("SKIP  purchase total (no supplier on this server)");
    } else {
      const purchase = await call("POST", "/purchase", {
        token,
        body: {
          supplierId,
          items: [
            { productId, quantity: 3, unitCost: "0.10" },
            { productId, quantity: 1, unitCost: 0.2 },
          ],
        },
      });
      purchaseId = purchase.body?.data?.id;
      check(
        'purchase 3 x 0.10 + 1 x 0.20 totals exactly "0.50"',
        purchase.status === 201 && purchase.body.data.total_amount === "0.50",
        `${purchase.status} ${show(purchase.body)}`,
      );

      if (purchaseId) {
        const stored = await call("GET", `/purchase/${purchaseId}`, { token });
        const lines = (stored.body?.data?.purchase_items ?? []).map((line) => [
          line.unit_cost,
          line.total_cost,
        ]);
        check(
          "purchase lines are stored exactly",
          show(lines.sort()) === show([["0.10", "0.30"], ["0.20", "0.20"]]),
          show(lines),
        );
      }
    }

    // ---- Reports and dashboard -------------------------------------------
    const profit = await call("GET", "/reports/profit", { token });
    checkMoneyFields("profit report money is 2-decimal strings", profit.body?.data, [
      "revenue",
      "totalExpenses",
      "profit",
    ]);

    const revenue = await call("GET", "/reports/revenue", { token });
    checkMoneyFields("revenue report money is a 2-decimal string", revenue.body?.data, [
      "revenue",
    ]);

    const salesSummary = await call("GET", "/reports/sales-summary", { token });
    checkMoneyFields(
      "sales summary total is a 2-decimal string",
      salesSummary.body?.data,
      ["totalSales"],
    );

    const dashboard = await call("GET", "/dashboard", { token });
    checkMoneyFields("dashboard money is 2-decimal strings", dashboard.body?.data, [
      "totalRevenue",
      "totalExpenses",
      "profit",
    ]);
  } finally {
    // ---- Clean-up ----------------------------------------------------------
    if (purchaseId) {
      const res = await call("POST", `/purchase/${purchaseId}/void`, {
        token,
        body: { reason: "Smoke test clean-up" },
      });
      check("clean-up: void the purchase", res.status === 200, show(res.body));
    }
    if (productId) {
      const res = await call("DELETE", `/products/${productId}`, { token });
      check("clean-up: retire the product", res.status === 200, show(res.body));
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
    console.info(
      `\n${results.length - failed} passed, ${failed} failed`,
    );
    process.exitCode = failed > 0 ? 1 : 0;
  });
