const { z } = require("zod");
const { positiveInt, idParams, voidSchema } = require("./common");

const createPurchaseSchema = z.object({
  supplierId: positiveInt("supplierId"),
  userId: positiveInt("userId"),
  items: z
    .array(
      z.object({
        productId: positiveInt("productId"),
        quantity: positiveInt("Quantity"),
        unitCost: z.coerce
          .number({ message: "unitCost must be a number" })
          .min(0, "unitCost cannot be negative"),
      })
    )
    .min(1, "Purchase must contain at least one item"),
});

// PUT can change only non-financial fields. Anything else (items,
// quantities, costs, totals, status, void details...) is refused with a
// 400 instead of being silently dropped, so the caller knows the change
// did not happen. Money is corrected by voiding and re-recording.
const EDITABLE_FIELDS = ["supplierId", "userId"];

const updatePurchaseSchema = z.strictObject(
  {
    supplierId: positiveInt("supplierId"),
    userId: positiveInt("userId"),
  },
  {
    error: (issue) =>
      issue.code === "unrecognized_keys"
        ? `Only ${EDITABLE_FIELDS.join(" and ")} can be changed. To correct items or amounts, void the purchase and record a new one (not allowed: ${issue.keys.join(", ")})`
        : undefined,
  }
);

// Ready to pass to validate()
const purchaseRequests = {
  create: { body: createPurchaseSchema },
  update: { params: idParams(), body: updatePurchaseSchema },
  byId: { params: idParams() },
  void: { params: idParams(), body: voidSchema },
};

module.exports = {
  createPurchaseSchema,
  updatePurchaseSchema,
  purchaseRequests,
};
