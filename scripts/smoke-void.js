// Smoke test: mistakes are corrected with a visible reversal. Run against a
// REAL running server (staging, or a local one) AFTER `npm run db:migrate`.
// It only uses the HTTP API.
//
//   SMOKE_BASE_URL=https://staging.example.com \
//   SMOKE_ADMIN_EMAIL=admin@example.com SMOKE_ADMIN_PASSWORD=... \
//   SMOKE_ALLOW_WRITES=1 npm run smoke:void
//
// Instead of the email/password you can give SMOKE_TOKEN (an ADMIN token).
//
// SMOKE_ALLOW_WRITES=1 is required: it records ONE purchase, ONE sale and
// ONE return, which by design can never be deleted (they end up VOIDED).
// The throwaway product costs 0 and is priced 0, so revenue, profit and
// stock value do not change. A throwaway supplier is also left behind
// (suppliers cannot be deleted through the API).
//
// What it checks:
// - a purchase cannot be voided while part of its stock is sold (409, and
//   nothing changes)
// - a partial return puts stock back; returning more than is left is 409
// - two voids of the same sale sent at the SAME time: exactly one wins,
//   the other is 409, and the stock goes back only once
// - the voided sale is still readable, with who/when/why
// - voiding the purchase takes its stock back out; a second void is 409
// - DELETE on a purchase is 405, PUT with money fields is 400, PUT on a
//   voided purchase is 409
// - every stock change left a movement with a matching reference
// - revenue is the same before and after
// Clean-up: the product and category are retired. Exits 1 if a check fails.

const baseUrl = (process.env.SMOKE_BASE_URL || "").replace(/\/+$/, "");
if (!baseUrl) {
  console.error("Set SMOKE_BASE_URL, e.g. SMOKE_BASE_URL=https://staging.example.com");
  process.exit(2);
}
if (process.env.SMOKE_ALLOW_WRITES !== "1") {
  console.error(
    "Set SMOKE_ALLOW_WRITES=1: this records one purchase, one sale and one return, which cannot be deleted."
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

const main = async () => {
  const token = await getToken();
  if (!token) {
    console.error("Give SMOKE_TOKEN, or SMOKE_ADMIN_EMAIL and SMOKE_ADMIN_PASSWORD for an ADMIN");
    process.exit(2);
  }

  const me = dataOf(await call("GET", "/auth/profile", { token }));
  const stockOf = async (productId) =>
    dataOf(await call("GET", `/inventory/product/${productId}`, { token })).quantity;
  const revenueNow = async () => dataOf(await call("GET", "/reports/revenue", { token })).revenue;

  let categoryId;
  let productId;

  try {
    const revenueBefore = await revenueNow();

    const category = await call("POST", "/category", {
      token,
      body: { name: `Smoke void ${stamp}` },
    });
    categoryId = dataOf(category).id;
    check("create a throwaway category", category.status === 201, show(category.body));
    if (!categoryId) return;

    const product = await call("POST", "/products", {
      token,
      body: {
        name: `Smoke void ${stamp}`,
        sku: `SMOKE-VOID-${stamp}`,
        category_id: categoryId,
        cost_price: 0,
        selling_price: 0,
      },
    });
    productId = dataOf(product).id;
    check("create a throwaway product (cost 0, price 0)", product.status === 201, show(product.body));
    if (!productId) return;

    const supplier = await call("POST", "/suppliers", {
      token,
      body: { name: `Smoke void ${stamp}` },
    });
    const supplierId = dataOf(supplier).id;
    check("create a throwaway supplier", supplier.status === 201, show(supplier.body));
    if (!supplierId) return;

    // ---- Purchase 10, sell 4 ----------------------------------------------------
    const purchase = await call("POST", "/purchase", {
      token,
      body: { supplierId, items: [{ productId, quantity: 10, unitCost: 0 }] },
    });
    const purchaseId = dataOf(purchase).id;
    check(
      "a new purchase is COMPLETED",
      purchase.status === 201 && dataOf(purchase).status === "COMPLETED",
      show(purchase.body)
    );
    if (!purchaseId) return;

    const sale = await call("POST", "/sales", {
      token,
      body: { items: [{ productId, quantity: 4 }] },
    });
    const saleId = dataOf(sale).id;
    check("a new sale is COMPLETED", sale.status === 201 && dataOf(sale).status === "COMPLETED", show(sale.body));
    if (!saleId) return;

    const lineId = ((dataOf(await call("GET", `/sales/${saleId}`, { token })).sale_items || [])[0] || {}).id;
    check("stock is 6 after buying 10 and selling 4", (await stockOf(productId)) === 6);

    // ---- The purchase cannot be voided while 4 of its 10 are sold ---------------
    const earlyVoid = await call("POST", `/purchase/${purchaseId}/void`, {
      token,
      body: { reason: "Smoke test: too early" },
    });
    const earlyDetails = (earlyVoid.body && earlyVoid.body.error && earlyVoid.body.error.details) || {};
    check(
      "voiding the purchase while 4 are sold is 409 with product, required and available",
      earlyVoid.status === 409 &&
        earlyDetails.productId === productId &&
        earlyDetails.required === 10 &&
        earlyDetails.available === 6,
      show(earlyVoid.body)
    );
    check("stock is still 6 after the refused void", (await stockOf(productId)) === 6);

    // ---- Partial return -----------------------------------------------------------
    const ret = await call("POST", `/sales/${saleId}/returns`, {
      token,
      body: { reason: "Smoke test: one unit came back", items: [{ saleItemId: lineId, quantity: 1 }] },
    });
    check("return 1 of the 4 sold", ret.status === 201, show(ret.body));
    check("stock is 7 after the return", (await stockOf(productId)) === 7);

    const overReturn = await call("POST", `/sales/${saleId}/returns`, {
      token,
      body: { reason: "Smoke test: too many", items: [{ saleItemId: lineId, quantity: 4 }] },
    });
    check("returning 4 more (only 3 left) is 409", overReturn.status === 409, show(overReturn.body));

    // ---- Two voids at the same time -------------------------------------------------
    const reason = "Smoke test: duplicate sale";
    const [first, second] = await Promise.all([
      call("POST", `/sales/${saleId}/void`, { token, body: { reason } }),
      call("POST", `/sales/${saleId}/void`, { token, body: { reason } }),
    ]);
    const statuses = [first.status, second.status].sort();
    check("two voids at once: one 200, one 409", show(statuses) === show([200, 409]), show([first.body, second.body]));
    check("stock is 10: the 3 still out came back once", (await stockOf(productId)) === 10);

    const voidedSale = dataOf(await call("GET", `/sales/${saleId}`, { token }));
    check(
      "the voided sale is still there with who, when and why",
      voidedSale.status === "VOIDED" &&
        voidedSale.voided_by === me.id &&
        Boolean(voidedSale.voided_at) &&
        voidedSale.void_reason === reason &&
        (voidedSale.sale_returns || []).length === 1,
      show(voidedSale)
    );

    const returnAfterVoid = await call("POST", `/sales/${saleId}/returns`, {
      token,
      body: { reason: "Smoke test", items: [{ saleItemId: lineId, quantity: 1 }] },
    });
    check("a voided sale takes no returns (409)", returnAfterVoid.status === 409, show(returnAfterVoid.body));

    // ---- Purchase: no delete, no money edits, void --------------------------------
    const del = await call("DELETE", `/purchase/${purchaseId}`, { token });
    check("DELETE on a purchase is 405", del.status === 405, show(del.body));

    const moneyEdit = await call("PUT", `/purchase/${purchaseId}`, {
      token,
      body: { supplierId, total_amount: 1 },
    });
    check("PUT with a money field is 400", moneyEdit.status === 400, show(moneyEdit.body));

    const voidPurchase = await call("POST", `/purchase/${purchaseId}/void`, {
      token,
      body: { reason: "Smoke test: wrong supplier" },
    });
    check(
      "void the purchase",
      voidPurchase.status === 200 && dataOf(voidPurchase).status === "VOIDED",
      show(voidPurchase.body)
    );
    check("stock is 0 after the purchase is voided", (await stockOf(productId)) === 0);

    const voidAgain = await call("POST", `/purchase/${purchaseId}/void`, {
      token,
      body: { reason: "Smoke test: again" },
    });
    check("voiding the purchase again is 409", voidAgain.status === 409, show(voidAgain.body));

    const editVoided = await call("PUT", `/purchase/${purchaseId}`, {
      token,
      body: { supplierId },
    });
    check("a voided purchase cannot be edited (409)", editVoided.status === 409, show(editVoided.body));

    // ---- Movements and revenue ---------------------------------------------------
    const movements = dataOf(await call("GET", `/inventory/movements/product/${productId}`, { token }));
    const trail = (Array.isArray(movements) ? movements : []).map((m) => `${m.type} ${m.quantity} ${m.reference}`);
    const expected = [
      `IN 10 PURCHASE-${purchaseId}`,
      `OUT 4 SALE-${saleId}`,
      `IN 1 SALE-${saleId}-RETURN-${dataOf(ret).id}`,
      `IN 3 SALE-${saleId}-VOID`,
      `OUT 10 PURCHASE-${purchaseId}-VOID`,
    ];
    check("every stock change left a matching movement", show(trail) === show(expected), show(trail));

    const revenueAfter = await revenueNow();
    check("revenue is unchanged", revenueAfter === revenueBefore, `${revenueBefore} -> ${revenueAfter}`);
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
