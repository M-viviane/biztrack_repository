const { z } = require("zod");

// Used by both stock-in and stock-out.
const stockMovementSchema = z.object({
  productId: z.coerce
    .number()
    .int("productId must be an integer")
    .positive("productId must be greater than 0"),
  quantity: z.coerce
    .number()
    .int("Quantity must be an integer")
    .positive("Quantity must be greater than 0"),
  reference: z.string().trim().max(100).optional(),
});

module.exports = {
  stockMovementSchema,
};
