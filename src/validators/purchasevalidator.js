const { z } = require("zod");
const { positiveInt, idParams } = require("./common");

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

const updatePurchaseSchema = z.object({
  supplierId: positiveInt("supplierId"),
  userId: positiveInt("userId"),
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
