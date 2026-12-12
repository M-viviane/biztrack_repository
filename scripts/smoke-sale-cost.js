// Smoke test: a sale keeps the cost at the time of sale. Run against a REAL
// running server (staging, or a local one) AFTER `npm run db:migrate`.
// It only uses the HTTP API.
//
//   SMOKE_BASE_URL=https://staging.example.com \
//   SMOKE_ADMIN_EMAIL=admin@example.com SMOKE_ADMIN_PASSWORD=... \
//   SMOKE_ALLOW_SALES=1 npm run smoke:sale-cost
//
// Instead of the email/password you can give SMOKE_TOKEN (an ADMIN token).
//
// SMOKE_ALLOW_SALES=1 is required: it records ONE sale, and sales cannot be
// deleted. The throwaway product is priced 0 (revenue does not change) and
// costs 1, so the server's cost of goods sold goes up by 3.
//
// What it checks:
// - a sale with the same product on two lines, plus prices and a total from
//   the "client", is saved as ONE line of 3, with the total from the server
// - the line keeps unit_cost 1 after the product's cost is changed to 5
// - the profit report returns costOfGoodsSold and grossProfit
// - a retired product cannot be sold (409)
// Clean-up: the product and category are retired. Exits 1 if a check fails.

const baseUrl = (process.env.SMOKE_BASE_URL || "").replace(/\/+$/, "");
if (!baseUrl) {
  console.error("Set SMOKE_BASE_URL, e.g. SMOKE_BASE_URL=https://staging.example.com");
  process.exit(2);
}
if (process.env.SMOKE_ALLOW_SALES !== "1") {
  console.error("Set SMOKE_ALLOW_SALES=1: this records one sale, which cannot be deleted.");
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
// Money is returned as a 2-decimal string ("1500.00"). Compared in cents, as
// integers, so no float rounding gets in the way.
const isMoney = (value) => typeof value === "string" && /^-?\d+\.\d{2}$/.test(value);
const cents = (value) => Math.round(Number(value) * 100);
const dataOf = (res) => (res.body && res.body.data) || {};

const main = async () => {
  const token = await getToken();
  if (!token) {
    console.error("Give SMOKE_TOKEN, or SMOKE_ADMIN_EMAIL and SMOKE_ADMIN_PASSWORD for an ADMIN");
    process.exit(2);
  }

  let categoryId;
  let productId;
  let productRetired = false;

  try {
    const category = await call("POST", "/category", {
      token,
      body: { name: `Smoke sale cost ${stamp}` },
    });
    categoryId = dataOf(category).id;
    check("create a throwaway category", category.status === 201, show(category.body));
    if (!categoryId) return;

    const product = await call("POST", "/products", {
      token,
      body: {
        name: `Smoke sale cost ${stamp}`,
        sku: `SMOKE-COST-${stamp}`,
        category_id: categoryId,
        cost_price: 1,
        selling_price: 0,
      },
    });
    productId = dataOf(product).id;
    check("create a throwaway product (cost 1, price 0)", product.status === 201, show(product.body));
    if (!productId) return;

    const stockIn = await call("POST", "/inventory/stock-in", {
      token,
      body: { productId, quantity: 5, reference: `smoke-sale-cost ${stamp}` },
    });
    check("stock in 5 units", stockIn.status === 201, show(stockIn.body));

    // ---- One sale: duplicate lines and client prices ----------------------
    const sale = await call("POST", "/sales", {
      token,
      body: {
        items: [
          { productId, quantity: 2, unitPrice: 999, unit_cost: 0 },
          { productId, quantity: 1, total_price: 999 },
        ],
        total_amount: 999,
      },
    });
    const saleId = dataOf(sale).id;
    check(
      "the sale is saved with the total from the server (0), not the client's 999",
      sale.status === 201 && Number(dataOf(sale).total_amount) === 0,
      `${sale.status} ${show(sale.body)}`
    );
    if (!saleId) return;

    const saved = await call("GET", `/sales/${saleId}`, { token });
    const lines = dataOf(saved).sale_items || [];
    check(
      "the two lines for one product are saved as ONE line of 3, with unit_cost 1",
      lines.length === 1 && lines[0].quantity === 3 && Number(lines[0].unit_cost) === 1,
      show(lines)
    );

    // ---- The cost changes afterwards ----------------------------------------
    const raise = await call("PUT", `/products/${productId}`, {
      token,
      body: { cost_price: 5 },
    });
    check("change the product's cost to 5", raise.status === 200, show(raise.body));

    const again = await call("GET", `/sales/${saleId}`, { token });
    const line = (dataOf(again).sale_items || [])[0] || {};
    check(
      "the sale still has unit_cost 1 after the cost change",
      Number(line.unit_cost) === 1,
      show(line)
    );

    // ---- Profit report ---------------------------------------------------------
    const profit = dataOf(await call("GET", "/reports/profit", { token }));
    check(
      "the profit report returns costOfGoodsSold, grossProfit and salesLinesWithoutCost",
      isMoney(profit.revenue) &&
        isMoney(profit.costOfGoodsSold) &&
        isMoney(profit.grossProfit) &&
        cents(profit.grossProfit) === cents(profit.revenue) - cents(profit.costOfGoodsSold) &&
        Number.isInteger(profit.salesLinesWithoutCost),
      show(profit)
    );

    // ---- Retired products cannot be sold ------------------------------------
    const retire = await call("DELETE", `/products/${productId}`, { token });
    productRetired = retire.status === 200;
    check("retire the product", productRetired, show(retire.body));

    const refused = await call("POST", "/sales", {
      token,
      body: { items: [{ productId, quantity: 1 }] },
    });
    check("a retired product cannot be sold (409)", refused.status === 409, show(refused.body));
  } finally {
    if (productId && !productRetired) {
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
    console.info(`\n${results.length - failed} passed, ${failed} failed`);
    process.exitCode = failed > 0 ? 1 : 0;
  });
