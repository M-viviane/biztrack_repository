const { z } = require("zod");
const { listQuery } = require("./listQuery");
const { positiveInt, idParams } = require("./common");

// Used by both stock-in and stock-out.
const stockMovementSchema = z.object({
  productId: positiveInt("productId"),
  quantity: positiveInt("Quantity"),
  reference: z.string().trim().max(100).optional(),
});

// Ready to pass to validate()
// Query of GET /api/inventory/movements and /movements/product/:productId.
// startDate / endDate filter on createdAt. Default: oldest first, as before.
const listMovementsSchema = listQuery({
  sortFields: ["createdAt", "id", "quantity"],
  defaultSort: "createdAt",
  defaultOrder: "asc",
  dateRange: true,
});

// Query of GET /api/inventory (stock levels).
const listInventorySchema = listQuery({
  sortFields: ["id", "quantity", "updatedAt"],
  defaultSort: "id",
  defaultOrder: "asc",
});

const inventoryRequests = {
  list: { query: listInventorySchema },
  movements: { query: listMovementsSchema },
  movementsByProduct: {
    params: idParams("productId"),
    query: listMovementsSchema,
  },
  stockMovement: { body: stockMovementSchema },
  byProduct: { params: idParams("productId") },
};

module.exports = {
  listMovementsSchema,
  listInventorySchema,
  stockMovementSchema,
  inventoryRequests,
};
