const { z } = require("zod");

const positiveInt = (field) =>
  z.coerce
    .number()
    .int(`${field} must be an integer`)
    .positive(`${field} must be greater than 0`);

const createPurchaseSchema = z.object({
  supplierId: positiveInt("supplierId"),
  userId: positiveInt("userId"),
  items: z
    .array(
      z.object({
        productId: positiveInt("productId"),
        quantity: positiveInt("quantity"),
        unitCost: z.coerce
          .number()
          .finite()
          .min(0, "unitCost cannot be negative"),
      })
    )
    .min(1, "Purchase must contain at least one item"),
});

const updatePurchaseSchema = z.object({
  supplierId: positiveInt("supplierId"),
  userId: positiveInt("userId"),
});

module.exports = {
  createPurchaseSchema,
  updatePurchaseSchema,
};
