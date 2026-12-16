const { z } = require("zod");
const { listQuery } = require("./listQuery");
const {
  MAX_INT,
  positiveInt,
  idParams,
  reasonField,
  voidSchema,
} = require("./common");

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

// The same sale line sent twice is added together by the service, so the
// sum must still fit in an INTEGER column.
const checkMergedReturnQuantities = (items, ctx) => {
  const totals = new Map();
  for (const { saleItemId, quantity } of items) {
    if (!Number.isInteger(saleItemId) || !Number.isInteger(quantity)) return;
    totals.set(saleItemId, (totals.get(saleItemId) ?? 0) + quantity);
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
// and why. Only saleItemId and quantity are read: the refund is worked out
// from the price each line was sold at, so prices or totals sent by the
// client are stripped and never used.
const createSaleReturnSchema = z.object({
  reason: reasonField(),
  items: z
    .array(
      z.object({
        saleItemId: positiveInt("saleItemId"),
        quantity: positiveInt("Quantity"),
      }),
    )
    .min(1, "Return must contain at least one item")
    .superRefine(checkMergedReturnQuantities),
});

// Ready to pass to validate()
// Query of GET /api/sales. startDate / endDate filter on sale_date.
// Default order: newest first (id desc), as before.
const listSalesSchema = listQuery({
  sortFields: ["id", "sale_date", "total_amount"],
  defaultSort: "id",
  defaultOrder: "desc",
  dateRange: true,
});

const saleRequests = {
  list: { query: listSalesSchema },
  create: { body: createSaleSchema },
  byId: { params: idParams() },
  void: { params: idParams(), body: voidSchema },
  createReturn: { params: idParams(), body: createSaleReturnSchema },
};

module.exports = {
  listSalesSchema,
  createSaleSchema,
  createSaleReturnSchema,
  saleRequests,
};
