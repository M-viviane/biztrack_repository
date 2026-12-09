const { z } = require("zod");
const { MAX_INT, positiveInt, idParams, reasonField, voidSchema } = require("./common");

// The seller is taken from the login token, so there is no userId here
// (a userId sent in the body is stripped).
const createSaleSchema = z.object({
  items: z
    .array(
      z.object({
        productId: positiveInt("productId"),
        quantity: positiveInt("Quantity"),
      })
    )
    .min(1, "Sale must contain at least one item"),
});

// The same line sent twice is added together by the service, so the sum
// must still fit in an INTEGER column.
const checkMergedReturnQuantities = (items, ctx) => {
  const totals = new Map();

  for (const item of items) {
    totals.set(item.saleItemId, (totals.get(item.saleItemId) ?? 0) + item.quantity);
  }

  for (const [saleItemId, total] of totals) {
    if (total > MAX_INT) {
      ctx.addIssue({
        code: "custom",
        message: `Total quantity for sale line ${saleItemId} is too large`,
      });
    }
  }
};

// A partial return: which lines of the sale come back, how many of each,
// and why. Prices are never taken from the client: the refund is worked
// out from the price each line was sold at.
const createSaleReturnSchema = z.object({
  reason: reasonField(),
  items: z
    .array(
      z.object({
        saleItemId: positiveInt("saleItemId"),
        quantity: positiveInt("Quantity"),
      })
    )
    .min(1, "Return must contain at least one item")
    .superRefine(checkMergedReturnQuantities),
});

// Ready to pass to validate()
const saleRequests = {
  create: { body: createSaleSchema },
  byId: { params: idParams() },
  void: { params: idParams(), body: voidSchema },
  createReturn: { params: idParams(), body: createSaleReturnSchema },
};

module.exports = {
  createSaleSchema,
  createSaleReturnSchema,
  saleRequests,
};
