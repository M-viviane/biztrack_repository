// Raw SQL is not seen by the business-scope extension
// (src/config/tenantExtension.js), so every raw query in the app must name
// the business itself. This test reads the source: a new $queryRaw /
// $executeRaw on a business table without business_id fails here.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { BUSINESS_TABLES } = require("../scripts/tenancy-preflight");

const srcDir = path.join(__dirname, "..", "src");

const sourceFiles = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith(".js") ? [full] : [];
  });

// Every raw call with its tagged-template text.
const rawQueries = (file) => {
  const text = fs.readFileSync(file, "utf8");
  return [...text.matchAll(/\$(queryRaw|executeRaw)(Unsafe)?\s*(`[^`]*`|\()/g)].map(
    (m) => ({ file: path.relative(srcDir, file), call: m[0], unsafe: Boolean(m[2]) }),
  );
};

const queries = sourceFiles(srcDir).flatMap(rawQueries);

test("the app's raw SQL was found (the scan works)", () => {
  assert.ok(queries.length >= 5, `found ${queries.length}`);
});

test("no $queryRawUnsafe / $executeRawUnsafe and no raw call with a built string", () => {
  for (const q of queries) {
    assert.equal(q.unsafe, false, `${q.file}: ${q.call}`);
    assert.ok(q.call.includes("`"), `${q.file}: raw SQL must be a tagged template`);
  }
});

test("every raw query on a business table filters by business_id from the context", () => {
  for (const q of queries) {
    const tables = BUSINESS_TABLES.filter((t) => q.call.includes(`"${t}"`));
    if (tables.length === 0) continue;
    assert.match(
      q.call,
      /business_id = \$\{currentBusinessId\(\)\}/,
      `${q.file}: ${q.call}`,
    );
  }
});

test("every business table the preflight knows has a Prisma model with businessId", () => {
  const schema = fs.readFileSync(
    path.join(__dirname, "..", "prisma", "schema.prisma"),
    "utf8",
  );
  for (const table of BUSINESS_TABLES) {
    const model = [...schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)].find((m) =>
      m[2].includes(`@@map("${table}")`),
    );
    assert.ok(model, `a model maps to ${table}`);
    assert.match(model[2], /businessId\s+Int\s+@map\("business_id"\)/, table);
    assert.match(model[2], /@@index\(\[businessId/, `${table} is indexed by business`);
  }
});
