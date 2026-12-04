const { z } = require("zod");
const { idParams } = require("./common");

const createSupplierSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Supplier name is required")
    .max(100, "Supplier name must not exceed 100 characters"),
  phone: z.string().trim().max(30).optional(),
  email: z.string().trim().toLowerCase().email("Email is not valid").optional(),
  address: z.string().trim().max(255).optional(),
});

// Ready to pass to validate()
const supplierRequests = {
  create: { body: createSupplierSchema },
  byId: { params: idParams() },
};

module.exports = {
  createSupplierSchema,
  supplierRequests,
};
