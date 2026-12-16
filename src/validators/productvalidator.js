const { z } = require("zod");
const { listQuery, booleanParam } = require("./listQuery");
const { positiveInt, idParams, money } = require("./common");

// isActive is NOT accepted here: retiring/restoring only happens through
// DELETE /:id and PATCH /:id/restore. Unknown fields are stripped.
const createProductSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Product name is required")
    .max(100, "Product name must not exceed 100 characters"),

  sku: z
    .string()
    .trim()
    .min(1, "SKU is required")
    .max(50, "SKU must not exceed 50 characters"),

  // Money: at most 2 decimals, sent on as a string (see common.js money()).
  cost_price: money("Cost price"),

  selling_price: money("Selling price"),

  category_id: positiveInt("Category ID"),

  unit: z.string().trim().max(30).optional(),
  description: z.string().trim().max(500).optional(),
});

// Every field optional; category_id may also be null to clear it.
const updateProductSchema = createProductSchema.partial().extend({
  category_id: positiveInt("Category ID").nullable().optional(),
});

// Ready to pass to validate()
// Query of GET /api/products. search matches name or SKU (contains, any
// case); isActive=false (retired products) is for ADMIN only (checked in
// the controller, which knows the role).
const listProductsSchema = listQuery({
  sortFields: ["id", "name", "sku", "cost_price", "selling_price"],
  defaultSort: "id",
  defaultOrder: "asc",
  filters: {
    search: z
      .string({ message: "search must be text" })
      .trim()
      .min(1, "search must not be empty")
      .max(100, "search must be at most 100 characters")
      .optional(),
    categoryId: positiveInt("categoryId").optional(),
    isActive: booleanParam("isActive").optional(),
  },
});

const productRequests = {
  list: { query: listProductsSchema },
  create: { body: createProductSchema },
  update: { params: idParams(), body: updateProductSchema },
  byId: { params: idParams() },
};

module.exports = {
  listProductsSchema,
  createProductSchema,
  updateProductSchema,
  productRequests,
};
