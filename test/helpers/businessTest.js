// Test helper: node:test's test(), with each test body run inside one
// business, the way authMiddleware runs a logged-in request.
//
// For test files that call services or controllers directly (skipping the
// middleware). Code that needs the current business (raw row locks,
// the business-scope extension) then sees TEST_BUSINESS_ID, as it would in
// a real request.
//
//   const test = require("./helpers/businessTest");

const { test } = require("node:test");

const { runWithBusiness } = require("../../src/config/tenantContext");
const { TEST_BUSINESS_ID } = require("./session");

const businessTest = (name, ...rest) => {
  const fn = rest.pop();
  return test(name, ...rest, (t) =>
    runWithBusiness(TEST_BUSINESS_ID, () => fn(t)),
  );
};

module.exports = businessTest;
