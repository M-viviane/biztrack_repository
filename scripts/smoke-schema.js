// Smoke test for the consistent, constrained schema, run against a REAL
// running server (staging, or a local one) AFTER `npm run db:migrate`.
// It only uses the HTTP API. See docs/adr/0002-consistent-constrained-schema.md.
//
//   SMOKE_BASE_URL=https://staging.example.com \
//   SMOKE_ADMIN_EMAIL=admin@example.com SMOKE_ADMIN_PASSWORD=... \
//   npm run smoke:schema
//
// Instead of the admin email/password you can give SMOKE_ADMIN_TOKEN.
//
// What it does, as the admin:
// - creates a throwaway category and checks created_at was filled in
// - checks the same name in another case is refused (409)
// - checks every supplier, user and sale has its dates (created_at etc.)
// - records a purchase (needs an existing supplier; skipped if none) and
//   checks it is returned with purchase_date, not "purchase datee"
// - checks taking out more stock than there is is refused (409)
// - creates an expense, edits it, and checks updatedAt moved forward
// Clean-up: the purchase and the expense are deleted, the product and the
// category are retired (the API cannot delete them). The product keeps the
// stock the purchase added; it is retired, so it is never counted.
// Exits with code 1 if any check fails.

const baseUrl = (process.env.SMOKE_BASE_URL || "").replace(/\/+$/, "");
if (!baseUrl) {
  console.error(
    "Set SMOKE_BASE_URL, e.g. SMOKE_BASE_URL=https://staging.example.com",
  );
  process.exit(2);
}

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

// A date as the API sends it: an ISO 8601 string.
const isTimestamp = (value) =>
  typeof value === "string" &&
  !Number.isNaN(Date.parse(value)) &&
  value.includes("T");

// Every row in `rows` has a timestamp in each of `fields`.
const checkDates = (name, rows, fields) => {
  if (!Array.isArray(rows)) {
    check(name, false, `not a list: ${show(rows)}`);
    return;
  }
  const wrong = rows
    .flatMap((row) => fields.map((f) => [row.id, f, row[f]]))
    .filter(([, , value]) => !isTimestamp(value));
  check(
    `${name} (${rows.length} rows)`,
    wrong.length === 0,
    wrong
      .slice(0, 5)
      .map(([id, f, v]) => `id ${id} ${f}=${show(v)}`)
      .join(", "),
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
  let expenseId;

  try {
    // ---- Category: created_at default and unique name ---------------------
    const name = `Smoke schema ${stamp}`;
    const category = await call("POST", "/category", { token, body: { name } });
    categoryId = category.body?.data?.id;
    check(
      "create a throwaway category",
      category.status === 201,
      show(category.body),
    );
    if (!categoryId) return;

    check(
      "the new category got created_at from the database",
      isTimestamp(category.body.data.created_at),
      show(category.body.data),
    );

    const duplicate = await call("POST", "/category", {
      token,
      body: { name: name.toUpperCase() },
    });
    check(
      "the same name in another case is refused with 409",
      duplicate.status === 409 && duplicate.body?.error?.code === "CONFLICT",
      `${duplicate.status} ${show(duplicate.body)}`,
    );

    // ---- Dates on existing rows (read-only) --------------------------------
    const suppliers = await call("GET", "/suppliers", { token });
    checkDates(
      "every supplier has a created_at timestamp",
      suppliers.body?.data,
      ["created_at"],
    );

    const users = await call("GET", "/users", { token });
    checkDates("every user has created_at and updated_at", users.body?.data, [
      "created_at",
      "updated_at",
    ]);

    const sales = await call("GET", "/sales", { token });
    checkDates("every sale has sale_date and created_at", sales.body?.data, [
      "sale_date",
      "created_at",
    ]);

    // ---- Purchase: renamed columns -----------------------------------------
    const product = await call("POST", "/products", {
      token,
      body: {
        name,
        sku: `SMOKE-SCHEMA-${stamp}`,
        category_id: categoryId,
        cost_price: "1.00",
        selling_price: "2.00",
      },
    });
    productId = product.body?.data?.id;
    check(
      "create a product (isActive is still returned)",
      product.status === 201 && product.body.data.isActive === true,
      show(product.body),
    );
    if (!productId) return;

    const supplierId = suppliers.body?.data?.[0]?.id;
    if (!supplierId) {
      console.info("SKIP  purchase checks (no supplier on this server)");
    } else {
      const purchase = await call("POST", "/purchase", {
        token,
        body: {
          supplierId,
          items: [{ productId, quantity: 2, unitCost: "1.00" }],
        },
      });
      purchaseId = purchase.body?.data?.id;
      const data = purchase.body?.data ?? {};
      check(
        "a purchase is returned with purchase_date and total_amount",
        purchase.status === 201 &&
          isTimestamp(data.purchase_date) &&
          isTimestamp(data.created_at) &&
          data.total_amount === "2.00" &&
          !("purchase_datee" in data),
        `${purchase.status} ${show(purchase.body)}`,
      );

      // ---- Stock can never go below 0 -------------------------------------
      const tooMuch = await call("POST", "/inventory/stock-out", {
        token,
        body: { productId, quantity: 3, reference: `smoke ${stamp}` },
      });
      check(
        "taking out more stock than there is is refused with 409",
        tooMuch.status === 409 && tooMuch.body?.error?.code === "CONFLICT",
        `${tooMuch.status} ${show(tooMuch.body)}`,
      );

      const stock = await call("GET", `/inventory/product/${productId}`, {
        token,
      });
      check(
        "stock is unchanged and has updatedAt",
        stock.body?.data?.quantity === 2 &&
          isTimestamp(stock.body?.data?.updatedAt),
        show(stock.body),
      );
    }

    // ---- Expense: @updatedAt ------------------------------------------------
    const expense = await call("POST", "/expenses", {
      token,
      body: {
        title: `Smoke schema ${stamp}`,
        category: "OTHER",
        amount: "1.00",
      },
    });
    expenseId = expense.body?.data?.id;
    check(
      "create a throwaway expense",
      expense.status === 201,
      show(expense.body),
    );

    if (expenseId) {
      const before = Date.parse(expense.body.data.updatedAt);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const edited = await call("PUT", `/expenses/${expenseId}`, {
        token,
        body: { title: `Smoke schema ${stamp} (edited)` },
      });
      check(
        "editing an expense moves updatedAt forward",
        edited.status === 200 &&
          Date.parse(edited.body?.data?.updatedAt) > before,
        `${edited.status} ${show(edited.body)}`,
      );
    }
  } finally {
    // ---- Clean-up ----------------------------------------------------------
    if (purchaseId) {
      const res = await call("DELETE", `/purchase/${purchaseId}`, { token });
      check(
        "clean-up: delete the purchase",
        res.status === 200,
        show(res.body),
      );
    }
    if (expenseId) {
      const res = await call("DELETE", `/expenses/${expenseId}`, { token });
      check("clean-up: delete the expense", res.status === 200, show(res.body));
    }
    if (productId) {
      const res = await call("DELETE", `/products/${productId}`, { token });
      check("clean-up: retire the product", res.status === 200, show(res.body));
    }
    if (categoryId) {
      const res = await call("DELETE", `/category/${categoryId}`, { token });
      check(
        "clean-up: retire the category",
        res.status === 200,
        show(res.body),
      );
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
