/* eslint-disable no-console -- a command-line script: printing PASS/FAIL is its output */
// Smoke test: stock is never oversold, even under parallel requests.
// Run against a REAL running server (staging, or a local one) AFTER
// `npm run db:migrate`. It only uses the HTTP API.
//
//   SMOKE_BASE_URL=https://staging.example.com \
//   SMOKE_ADMIN_EMAIL=admin@example.com SMOKE_ADMIN_PASSWORD=... \
//   npm run smoke:stock
//
// Instead of the email/password you can give SMOKE_TOKEN (an ADMIN token).
//
// What it does:
// - creates a throwaway category and product, and stocks in 10 units
// - fires 20 stock-outs of 1 unit AT THE SAME TIME: exactly 10 must succeed
//   (200), 10 must be refused (409), and the stock must end at 0
// - with SMOKE_ALLOW_SALES=1, does the same with 20 parallel SALES. Off by
//   default: sales cannot be deleted, so 10 sales (priced 0, so revenue is
//   unchanged) stay on the server.
// Clean-up: the product and category are retired (the API cannot delete
// them). Their stock is 0 and the stock movements stay, as for any product.
// Exits with code 1 if any check fails.

const baseUrl = (process.env.SMOKE_BASE_URL || "").replace(/\/+$/, "");
if (!baseUrl) {
  console.error("Set SMOKE_BASE_URL, e.g. SMOKE_BASE_URL=https://staging.example.com");
  process.exit(2);
}

const PARALLEL = 20;
const STOCK = 10;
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
  return res.status === 200 ? res.body.data.token : null;
};

const show = (value) => JSON.stringify(value);

const countStatuses = (responses) => {
  const counts = {};
  for (const { status } of responses) counts[status] = (counts[status] || 0) + 1;
  return counts;
};

const stockOf = async (token, productId) => {
  const res = await call("GET", `/inventory/product/${productId}`, { token });
  return res.body && res.body.data ? res.body.data.quantity : undefined;
};

// Stocks in STOCK units, fires PARALLEL requests at once, checks the outcome.
const race = async (token, productId, label, fire, okStatus) => {
  const stockIn = await call("POST", "/inventory/stock-in", {
    token,
    body: { productId, quantity: STOCK, reference: `smoke-stock ${stamp}` },
  });
  check(`stock in ${STOCK} units (${label})`, stockIn.status === 201, show(stockIn.body));
  if (stockIn.status !== 201) return;

  const responses = await Promise.all(Array.from({ length: PARALLEL }, fire));
  const counts = countStatuses(responses);
  check(
    `${PARALLEL} parallel ${label} for ${STOCK} units: exactly ${STOCK} succeed, ${PARALLEL - STOCK} get 409`,
    counts[okStatus] === STOCK && counts[409] === PARALLEL - STOCK,
    show(counts)
  );

  const left = await stockOf(token, productId);
  check(`stock ends at 0 after the ${label}`, left === 0, `stock is ${left}`);
};

const main = async () => {
  const token = await getToken();
  if (!token) {
    console.error("Give SMOKE_TOKEN, or SMOKE_ADMIN_EMAIL and SMOKE_ADMIN_PASSWORD for an ADMIN");
    process.exit(2);
  }

  let categoryId;
  let productId;

  try {
    const category = await call("POST", "/category", {
      token,
      body: { name: `Smoke stock ${stamp}` },
    });
    categoryId = category.body && category.body.data && category.body.data.id;
    check("create a throwaway category", category.status === 201, show(category.body));
    if (!categoryId) return;

    const product = await call("POST", "/products", {
      token,
      body: {
        name: `Smoke stock ${stamp}`,
        sku: `SMOKE-STOCK-${stamp}`,
        category_id: categoryId,
        cost_price: 0,
        selling_price: 0, // sales of it do not change revenue
      },
    });
    productId = product.body && product.body.data && product.body.data.id;
    check("create a throwaway product", product.status === 201, show(product.body));
    if (!productId) return;

    await race(
      token,
      productId,
      "stock-outs",
      () =>
        call("POST", "/inventory/stock-out", {
          token,
          body: { productId, quantity: 1, reference: `smoke-stock ${stamp}` },
        }),
      200
    );

    if (process.env.SMOKE_ALLOW_SALES === "1") {
      await race(
        token,
        productId,
        "sales",
        () => call("POST", "/sales", { token, body: { items: [{ productId, quantity: 1 }] } }),
        201
      );
    } else {
      console.info("SKIP  parallel sales (set SMOKE_ALLOW_SALES=1; they cannot be deleted)");
    }
  } finally {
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
    console.info(`\n${results.length - failed} passed, ${failed} failed`);
    process.exitCode = failed > 0 ? 1 : 0;
  });
