// Smoke test for paginated, filtered and sorted lists, run against a REAL
// running server (staging, or a local one) AFTER `npm run db:migrate`.
// It only uses the HTTP API and is READ-ONLY: it creates, changes and
// deletes nothing, so it is safe on a database with real data.
//
//   SMOKE_BASE_URL=https://staging.example.com \
//   SMOKE_ADMIN_EMAIL=admin@example.com SMOKE_ADMIN_PASSWORD=... \
//   npm run smoke:lists
//
// Instead of the admin email/password you can give SMOKE_ADMIN_TOKEN.
//
// What it checks, as the admin, on every list endpoint:
// - no query: { data: [...], meta: { page: 1, limit: 20, total } } and at
//   most 20 rows
// - page 2 with limit 1 is a different row than page 1 (when there are 2+)
// - limit=100 is accepted, limit=101, page=0, an unknown sort field and
//   order=sideways are 400
// - sorting asc / desc really orders the rows
// - a date range only returns rows inside it, and its total is not more
//   than the unfiltered total
// - product search, category and active filters return only matching rows
// - the response time of each first page (printed, not a pass/fail)
// Exits with code 1 if any check fails.

const baseUrl = (process.env.SMOKE_BASE_URL || "").replace(/\/+$/, "");
if (!baseUrl) {
  console.error(
    "Set SMOKE_BASE_URL, e.g. SMOKE_BASE_URL=https://staging.example.com",
  );
  process.exit(2);
}

const results = [];

const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.info(
    `${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  (${detail})`}`,
  );
};

const call = async (path, token) => {
  const started = Date.now();
  const res = await fetch(`${baseUrl}/api${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text.slice(0, 200) };
  }
  return { status: res.status, body: json, ms: Date.now() - started };
};

const getAdminToken = async () => {
  if (process.env.SMOKE_ADMIN_TOKEN) return process.env.SMOKE_ADMIN_TOKEN;
  const { SMOKE_ADMIN_EMAIL, SMOKE_ADMIN_PASSWORD } = process.env;
  if (!SMOKE_ADMIN_EMAIL || !SMOKE_ADMIN_PASSWORD) return null;
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: SMOKE_ADMIN_EMAIL,
      password: SMOKE_ADMIN_PASSWORD,
    }),
  });
  const body = await res.json().catch(() => null);
  return res.status === 200 ? body.data.accessToken : null;
};

const show = (value) => JSON.stringify(value).slice(0, 300);

const isPage = (res, page, limit) =>
  res.status === 200 &&
  Array.isArray(res.body?.data) &&
  res.body.meta?.page === page &&
  res.body.meta?.limit === limit &&
  Number.isInteger(res.body.meta?.total) &&
  res.body.data.length <= limit &&
  res.body.data.length <= res.body.meta.total;

// Numbers and dates only: text order depends on the database collation,
// so it is not compared here (text lists are checked by id).
const sortValue = (value) =>
  typeof value === "number" ? value : typeof value === "string" ? Number.isNaN(Number(value)) ? Date.parse(value) : Number(value) : NaN;

const sortedBy = (rows, field, order) =>
  rows.every((row, i) => {
    if (i === 0) return true;
    const before = sortValue(rows[i - 1][field]);
    const now = sortValue(row[field]);
    return order === "asc" ? before <= now : before >= now;
  });

// [path, a sort field with order to check, date field or null]
const LISTS = [
  ["/products", "id", null],
  ["/sales", "sale_date", "sale_date"],
  ["/purchase", "purchase_date", "purchase_date"],
  ["/expenses", "expenseDate", "expenseDate"],
  ["/inventory/movements", "createdAt", "createdAt"],
  ["/inventory", "quantity", null],
  ["/suppliers", "id", null],
  ["/category", "id", null],
  ["/users", "id", null],
];

const main = async () => {
  const token = await getAdminToken();
  if (!token) {
    check(
      "admin login",
      false,
      "set SMOKE_ADMIN_TOKEN or SMOKE_ADMIN_EMAIL + SMOKE_ADMIN_PASSWORD",
    );
    return;
  }

  for (const [path, sortField, dateField] of LISTS) {
    const first = await call(path, token);
    check(`${path}: default page { data, meta } (${first.ms} ms)`, isPage(first, 1, 20), show(first.body));
    if (!isPage(first, 1, 20)) continue;
    const { total } = first.body.meta;

    if (total >= 2) {
      const p1 = await call(`${path}?limit=1&page=1`, token);
      const p2 = await call(`${path}?limit=1&page=2`, token);
      check(
        `${path}: page 2 is a different row than page 1`,
        isPage(p1, 1, 1) && isPage(p2, 2, 1) && p1.body.data[0].id !== p2.body.data[0].id,
        show([p1.body, p2.body]),
      );
    }

    const max = await call(`${path}?limit=100`, token);
    check(`${path}: limit=100 is accepted`, isPage(max, 1, 100), show(max.body));
    for (const query of ["limit=101", "page=0", "sort=password", "order=sideways"]) {
      const res = await call(`${path}?${query}`, token);
      check(`${path}?${query} is 400`, res.status === 400, `${res.status}`);
    }

    for (const order of ["asc", "desc"]) {
      const res = await call(`${path}?sort=${sortField}&order=${order}&limit=100`, token);
      check(
        `${path}: sort=${sortField}&order=${order} orders the rows`,
        isPage(res, 1, 100) && sortedBy(res.body.data, sortField, order),
        show(res.body?.meta),
      );
    }

    if (dateField && total > 0) {
      // The day of the newest row: the range must contain only that day.
      const newest = await call(`${path}?sort=${dateField}&order=desc&limit=1`, token);
      const when = new Date(newest.body.data[0][dateField]);
      const day = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Africa/Kigali",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(when);
      const start = Date.parse(`${day}T00:00:00+02:00`);
      const end = start + 24 * 60 * 60 * 1000;
      const ranged = await call(`${path}?startDate=${day}&endDate=${day}&limit=100`, token);
      const inside = (ranged.body?.data || []).every((row) => {
        const t = Date.parse(row[dateField]);
        return t >= start && t < end;
      });
      check(
        `${path}: startDate=endDate=${day} returns only that Kigali day`,
        isPage(ranged, 1, 100) && ranged.body.data.length > 0 && inside && ranged.body.meta.total <= total,
        show(ranged.body?.meta),
      );
    }
  }

  // Product filters, built from a product that exists.
  const some = await call("/products?limit=1", token);
  const product = some.body?.data?.[0];
  if (product) {
    const term = product.sku.slice(0, 3);
    const found = await call(`/products?search=${encodeURIComponent(term)}&limit=100`, token);
    check(
      `/products?search=${term}: every row has it in name or SKU`,
      isPage(found, 1, 100) &&
        found.body.data.length > 0 &&
        found.body.data.every((p) =>
          `${p.name} ${p.sku}`.toLowerCase().includes(term.toLowerCase()),
        ),
      show(found.body?.meta),
    );
    if (product.category_id) {
      const byCategory = await call(`/products?categoryId=${product.category_id}&limit=100`, token);
      check(
        "/products?categoryId: only that category",
        isPage(byCategory, 1, 100) &&
          byCategory.body.data.every((p) => p.category_id === product.category_id),
        show(byCategory.body?.meta),
      );
    }
    for (const value of [true, false]) {
      const res = await call(`/products?isActive=${value}&limit=100`, token);
      check(
        `/products?isActive=${value}: only ${value ? "active" : "retired"} products`,
        isPage(res, 1, 100) && res.body.data.every((p) => p.isActive === value),
        show(res.body?.meta),
      );
    }
  } else {
    check("products to search (none yet: product filters skipped)", true);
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
