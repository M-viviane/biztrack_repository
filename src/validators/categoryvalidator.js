const { z } = require("zod");
const { listQuery } = require("./listQuery");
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
// Query of GET /api/category (active categories).
const listCategoriesSchema = listQuery({
  sortFields: ["id", "name", "created_at"],
  defaultSort: "id",
  defaultOrder: "asc",
});

const categoryRequests = {
  list: { query: listCategoriesSchema },
  create: { body: createCategorySchema },
  update: { params: idParams(), body: updateCategorySchema },
  byId: { params: idParams() },
};

module.exports = {
  listCategoriesSchema,
  createCategorySchema,
  updateCategorySchema,
  categoryRequests,
};
