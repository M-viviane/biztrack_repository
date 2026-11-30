const { z } = require("zod");

const createSupplierSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Supplier name is required")
    .max(100, "Supplier name must not exceed 100 characters"),
  phone: z.string().trim().max(30).optional(),
  email: z.string().trim().email("Email is not valid").optional(),
  address: z.string().trim().max(255).optional(),
});

module.exports = {
  createSupplierSchema,
};
