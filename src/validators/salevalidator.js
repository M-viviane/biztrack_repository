const { z } = require("zod");

// The seller is taken from the login token, so there is no userId here.
const createSaleSchema = z.object({
  items: z
    .array(
      z.object({
        productId: z.coerce
          .number()
          .int("productId must be an integer")
          .positive("productId must be greater than 0"),
        quantity: z.coerce
          .number()
          .int("Quantity must be an integer")
          .positive("Quantity must be greater than 0"),
      })
    )
    .min(1, "Sale must contain at least one item"),
});

module.exports = {
  createSaleSchema,
};
