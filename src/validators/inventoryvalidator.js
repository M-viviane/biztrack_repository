const { z } = require("zod");
const { positiveInt, idParams } = require("./common");

// Used by both stock-in and stock-out.
const stockMovementSchema = z.object({
  productId: positiveInt("productId"),
  quantity: positiveInt("Quantity"),
  reference: z.string().trim().max(100).optional(),
});

// Ready to pass to validate()
const inventoryRequests = {
  stockMovement: { body: stockMovementSchema },
  byProduct: { params: idParams("productId") },
};

module.exports = {
  stockMovementSchema,
  inventoryRequests,
};
