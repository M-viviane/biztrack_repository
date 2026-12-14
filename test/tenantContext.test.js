// src/config/tenantContext.js: the current business follows one request
// (AsyncLocalStorage), never leaks to another, and is never guessed.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: sleep } = require("node:timers/promises");

const {
  TenantContextError,
  runWithBusiness,
  runAsSystem,
  getTenantScope,
  currentBusinessId,
} = require("../src/config/tenantContext");

test("outside any business there is no business id: it throws, never guesses", () => {
  assert.equal(getTenantScope(), null);
  assert.throws(() => currentBusinessId(), TenantContextError);
});

test("runWithBusiness sets the business for everything it awaits", async () => {
  await runWithBusiness(7, async () => {
    assert.equal(currentBusinessId(), 7);
    await sleep(5);
    assert.equal(currentBusinessId(), 7);
    await Promise.all([sleep(1), sleep(2)]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(currentBusinessId(), 7);
  });
  // ...and nothing after it ends.
  assert.throws(() => currentBusinessId(), TenantContextError);
});

test("only a positive integer is a business id", () => {
  for (const bad of [0, -1, 1.5, "1", null, undefined, Number.NaN]) {
    assert.throws(() => runWithBusiness(bad, () => {}), TenantContextError, String(bad));
  }
});

test("the scope cannot be changed from inside", () => {
  runWithBusiness(3, () => {
    const scope = getTenantScope();
    assert.ok(Object.isFrozen(scope));
    assert.throws(() => {
      "use strict";
      scope.businessId = 4;
    }, TypeError);
    assert.equal(currentBusinessId(), 3);
  });
});

test("system mode needs a reason and has no business id", () => {
  assert.throws(() => runAsSystem("", () => {}), TenantContextError);
  assert.throws(() => runAsSystem("   ", () => {}), TenantContextError);
  runAsSystem("test: a reason", () => {
    assert.deepEqual(getTenantScope(), { system: "test: a reason" });
    // System mode is not a business: code that needs one still fails.
    assert.throws(() => currentBusinessId(), TenantContextError);
  });
});

test("an inner scope wins only inside it", async () => {
  await runWithBusiness(1, async () => {
    await runAsSystem("test: inner", async () => {
      assert.equal(getTenantScope().system, "test: inner");
    });
    await runWithBusiness(2, async () => {
      assert.equal(currentBusinessId(), 2);
    });
    assert.equal(currentBusinessId(), 1);
  });
});

test("1000 interleaved 'requests' never see each other's business", async () => {
  const seen = await Promise.all(
    Array.from({ length: 1000 }, (_, i) => {
      const businessId = (i % 7) + 1;
      return runWithBusiness(businessId, async () => {
        const ids = [currentBusinessId()];
        await sleep(Math.floor(Math.random() * 5));
        ids.push(currentBusinessId());
        await new Promise((resolve) => setImmediate(resolve));
        ids.push(currentBusinessId());
        return { businessId, ids };
      });
    }),
  );
  for (const { businessId, ids } of seen) {
    assert.deepEqual(ids, [businessId, businessId, businessId]);
  }
});

// Like a Prisma query: nothing runs until .then() is called, and it reads the
// scope at that moment.
const lazyQuery = () => ({
  then(resolve, reject) {
    return Promise.resolve()
      .then(() => getTenantScope())
      .then(resolve, reject);
  },
});

test("a lazy query RETURNED (not awaited) from the callback still runs in its scope", async () => {
  assert.deepEqual(await runWithBusiness(5, () => lazyQuery()), { businessId: 5 });
  assert.deepEqual(await runAsSystem("test: lazy", () => lazyQuery()), {
    system: "test: lazy",
  });
  // The scope does not leak out afterwards.
  assert.equal(getTenantScope(), null);
});

test("a lazy query created inside but started outside the scope has no business", async () => {
  let query;
  runWithBusiness(5, () => {
    query = lazyQuery();
  });
  assert.equal(await query, null);
});

test("plain return values are passed through unchanged (not turned into promises)", () => {
  assert.equal(runWithBusiness(5, () => 42), 42);
  assert.equal(runAsSystem("test: plain", () => null), null);
});
