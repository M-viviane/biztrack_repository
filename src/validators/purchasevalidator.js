const { z } = require("zod");
const { listQuery } = require("./listQuery");
const {
  positiveInt,
  idParams,
  money,
  MONEY_PATTERN,
  voidSchema,
} = require("./common");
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
// Anything financial (items, quantities, costs, totals) or about the
// record's state (status, void details) is refused with a 400 instead of
// being silently dropped, so the caller knows the change did not happen:
// money is corrected by voiding the purchase and recording a new one.
// userId / user_id are accepted and ignored (never written), as before.
const updatePurchaseSchema = z
  .strictObject(
    {
      supplierId: positiveInt("supplierId"),
      userId: z.unknown().optional(),
      user_id: z.unknown().optional(),
    },
    {
      error: (issue) =>
        issue.code === "unrecognized_keys"
          ? `Only supplierId can be changed. To correct items or amounts, void the purchase and record a new one (not allowed: ${issue.keys.join(", ")})`
          : undefined,
    },
  )
  .transform(({ supplierId }) => ({ supplierId }));

// Ready to pass to validate()
// Query of GET /api/purchase. startDate / endDate filter on purchase_date.
const listPurchasesSchema = listQuery({
  sortFields: ["id", "purchase_date", "total_amount"],
  defaultSort: "id",
  defaultOrder: "asc",
  dateRange: true,
});

const purchaseRequests = {
  list: { query: listPurchasesSchema },
  create: { body: createPurchaseSchema },
  update: { params: idParams(), body: updatePurchaseSchema },
  byId: { params: idParams() },
  void: { params: idParams(), body: voidSchema },
};

module.exports = {
  listPurchasesSchema,
  createPurchaseSchema,
  updatePurchaseSchema,
  purchaseRequests,
};
