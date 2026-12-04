const { z } = require("zod");
const { positiveInt, idParams } = require("./common");

// No userId: the purchase is always recorded for the logged-in user, so a
// userId sent in the body is stripped.
const createPurchaseSchema = z.object({
  supplierId: positiveInt("supplierId"),
  items: z
    .array(
      z.object({
        productId: positiveInt("productId"),
        quantity: positiveInt("Quantity"),
        unitCost: z.coerce
          .number({ message: "unitCost must be a number" })
          .min(0, "unitCost cannot be negative"),
      }),
    )
    .min(1, "Purchase must contain at least one item"),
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
