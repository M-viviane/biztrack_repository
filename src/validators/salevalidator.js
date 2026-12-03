const { z } = require("zod");
const { positiveInt, idParams } = require("./common");

// The seller is taken from the login token, so there is no userId here
// (a userId sent in the body is stripped).
const createSaleSchema = z.object({
  items: z
    .array(
      z.object({
        productId: positiveInt("productId"),
        quantity: positiveInt("Quantity"),
      }),
    )
    .min(1, "Sale must contain at least one item"),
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
