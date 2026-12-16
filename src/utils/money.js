// Money helpers. See docs/adr/0001-money-as-decimal.md.
//
// Rules:
// - Money is stored as DECIMAL(12,2): up to 9,999,999,999.99, exactly.
// - Money is never added or multiplied as a JS number (0.1 + 0.2 is not
//   0.3 in floating point). Use these helpers, which use Prisma's Decimal.
// - The API sends money as a string with exactly 2 decimals: "1500.00".
//
// Decimal is the same class as Prisma.Decimal (the generated client
// re-exports it from this runtime file). It is imported from the runtime
// so it works without `prisma generate`, e.g. in CI where tests use a
// fake database.
const { Decimal } = require("@prisma/client/runtime/client.js");
const { ConflictError } = require("./AppError");

const MONEY_SCALE = 2;
// Largest value a DECIMAL(12,2) column can hold.
const MONEY_MAX = new Decimal("9999999999.99");

// Any number, numeric string or Decimal -> Decimal with 2 decimals.
// Values from the database and from validated input already have at most
// 2 decimals, so the rounding (half up) is only a safety net.
const toMoney = (value) =>
  new Decimal(value).toDecimalPlaces(MONEY_SCALE, Decimal.ROUND_HALF_UP);

// null/undefined stays null (e.g. a product with no price yet).
const toMoneyOrNull = (value) =>
  value === null || value === undefined ? null : toMoney(value);

// Unit price x whole quantity. Exact: no rounding happens.
const lineTotal = (unitPrice, quantity) => toMoney(unitPrice).times(quantity);

// Adds money values; null/undefined count as 0. Returns a Decimal.
const sumMoney = (values) =>
  values.reduce(
    (total, value) =>
      value === null || value === undefined ? total : total.plus(value),
    new Decimal(0),
  );

// Decimal/number/string -> "1500.00". null/undefined count as 0, for totals.
const formatMoney = (value) =>
  toMoney(value === null || value === undefined ? 0 : value).toFixed(
    MONEY_SCALE,
  );

const isMoneyInRange = (value) => !toMoney(value).abs().greaterThan(MONEY_MAX);

// For services: refuses a computed total the database column cannot hold
// (it would otherwise fail as a 500). 409, like other rules that depend on
// stored data (e.g. a sale total depends on the prices in the database).
// Totals made only from request input are checked earlier, by Zod (400).
const assertMoneyInRange = (value, label) => {
  if (!isMoneyInRange(value)) {
    throw new ConflictError(
      `${label} is too large (maximum ${MONEY_MAX.toFixed(MONEY_SCALE)})`,
    );
  }
};

// JSON replacer for Express (app.set("json replacer", ...)): every Decimal
// in a response is sent as a string with exactly 2 decimals.
// `this[key]` is the value BEFORE Decimal's own toJSON ran ("1500"), so a
// Decimal can be told apart from a string. Must be a function, not an
// arrow function, to get `this`.
function moneyJsonReplacer(key, value) {
  const original = this[key];
  return Decimal.isDecimal(original) ? original.toFixed(MONEY_SCALE) : value;
}

module.exports = {
  Decimal,
  MONEY_SCALE,
  MONEY_MAX,
  toMoney,
  toMoneyOrNull,
  lineTotal,
  sumMoney,
  formatMoney,
  isMoneyInRange,
  assertMoneyInRange,
  moneyJsonReplacer,
};
