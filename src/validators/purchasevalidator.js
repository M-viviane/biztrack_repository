const { z } = require("zod");
const { positiveInt, idParams, money, MONEY_PATTERN } = require("./common");
const {
  MONEY_MAX,
  isMoneyInRange,
  lineTotal,
  sumMoney,
} = require("../utils/money");

// The purchase total and every line total must fit DECIMAL(12,2). They are
// computed with Decimal (never floats) from the already-checked items.
const checkPurchaseTotals = (items, ctx) => {
  // If an item is already invalid, its own error is reported; a total
  // cannot be computed from it.
  const allValid = items.every(
    (item) =>
      item &&
      typeof item.unitCost === "string" &&
      MONEY_PATTERN.test(item.unitCost) &&
      Number.isInteger(item.quantity),
  );
  if (!allValid) return;

  const maximum = MONEY_MAX.toFixed(2);
  const lineTotals = items.map((item, index) => {
    const total = lineTotal(item.unitCost, item.quantity);
    if (!isMoneyInRange(total)) {
      ctx.addIssue({
        code: "custom",
        path: [index],
        message: `Line total is too large (maximum ${maximum})`,
      });
    }
    return total;
  });

  if (!isMoneyInRange(sumMoney(lineTotals))) {
    ctx.addIssue({
      code: "custom",
      message: `Purchase total is too large (maximum ${maximum})`,
    });
  }
};

// No userId: the purchase is always recorded for the logged-in user, so a
// userId sent in the body is stripped.
const createPurchaseSchema = z.object({
  supplierId: positiveInt("supplierId"),
  items: z
    .array(
      z.object({
        productId: positiveInt("productId"),
        quantity: positiveInt("Quantity"),
        unitCost: money("unitCost"),
      }),
    )
    .min(1, "Purchase must contain at least one item")
    .superRefine(checkPurchaseTotals),
});

// Only the supplier can be changed; who recorded the purchase cannot.
const updatePurchaseSchema = z.object({
  supplierId: positiveInt("supplierId"),
});

// Ready to pass to validate()
const purchaseRequests = {
  create: { body: createPurchaseSchema },
  update: { params: idParams(), body: updatePurchaseSchema },
  byId: { params: idParams() },
};

module.exports = {
  createPurchaseSchema,
  updatePurchaseSchema,
  purchaseRequests,
};
