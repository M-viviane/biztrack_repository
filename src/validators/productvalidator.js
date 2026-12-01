const { z } = require("zod");
const { positiveInt, idParams } = require("./common");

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

  cost_price: z.coerce.number().min(0, "Cost price cannot be negative"),

  selling_price: z.coerce
    .number()
    .min(0, "Selling price cannot be negative"),

  category_id: positiveInt("Category ID"),

  unit: z.string().trim().max(30).optional(),
  description: z.string().trim().max(500).optional(),
});

// Every field optional; category_id may also be null to clear it.
const updateProductSchema = createProductSchema.partial().extend({
  category_id: positiveInt("Category ID").nullable().optional(),
});

// Ready to pass to validate()
const productRequests = {
  create: { body: createProductSchema },
  update: { params: idParams(), body: updateProductSchema },
  byId: { params: idParams() },
};

module.exports = {
  createProductSchema,
  updateProductSchema,
  productRequests,
};
