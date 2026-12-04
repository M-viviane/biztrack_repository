const { z } = require("zod");
const { idParams } = require("./common");

const createCategorySchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Category name is required")
    .max(100, "Category name must not exceed 100 characters"),
  description: z.string().trim().max(500).optional(),
});

const updateCategorySchema = createCategorySchema.partial();

// Ready to pass to validate()
const categoryRequests = {
  create: { body: createCategorySchema },
  update: { params: idParams(), body: updateCategorySchema },
  byId: { params: idParams() },
};

module.exports = {
  createCategorySchema,
  updateCategorySchema,
  categoryRequests,
};
