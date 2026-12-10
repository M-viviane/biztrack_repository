const { z } = require("zod");
const { MAX_INT, positiveInt, idParams } = require("./common");

// Lines for the same product are merged into one (saleService), so their
// quantities together must still fit the quantity column.
const checkMergedQuantities = (items, ctx) => {
  const totals = new Map();
  for (const { productId, quantity } of items) {
    if (!Number.isInteger(productId) || !Number.isInteger(quantity)) return;
    totals.set(productId, (totals.get(productId) ?? 0) + quantity);
  }
  for (const [productId, total] of totals) {
    if (total > MAX_INT) {
      ctx.addIssue({
        code: "custom",
        message: `Total quantity for product ${productId} is too large`,
      });
    }
  }
};

// Only productId and quantity are read. The seller comes from the login
// token, and prices, costs and the total come from the database, so
// anything else (userId, unitPrice, unit_cost, total_amount, ...) is
// stripped and never used.
const createSaleSchema = z.object({
  items: z
    .array(
      z.object({
        productId: positiveInt("productId"),
        quantity: positiveInt("Quantity"),
      }),
    )
    .min(1, "Sale must contain at least one item")
    .superRefine(checkMergedQuantities),
});

// Ready to pass to validate()
const saleRequests = {
  create: { body: createSaleSchema },
  byId: { params: idParams() },
};

module.exports = {
  createSaleSchema,
  saleRequests,
};
