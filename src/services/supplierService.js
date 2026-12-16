const prisma = require("../config/prisma");
const { paginate } = require("../utils/pagination");
const { NotFoundError } = require("../utils/AppError");

// CREATE SUPPLIER
// Input is already checked by Zod (src/validators/suppliervalidator.js).
const createSupplier = async ({ name, phone, email, address }) => {
  return await prisma.supplier.create({
    data: {
      name,
      phone,
      email,
      address,
    },
  });
};

// GET ALL SUPPLIERS
// One page; query is checked by Zod (listSuppliersSchema).
const getSuppliers = async ({ page, limit, sort, order }) =>
  paginate("supplier", { page, limit, sort, order });

// GET ONE SUPPLIER
const getSupplierById = async (id) => {
  const supplier = await prisma.supplier.findUnique({
    where: { id: Number(id) },
  });

  if (!supplier) {
    throw new NotFoundError("Supplier not found");
  }

  return supplier;
};

module.exports = {
  createSupplier,
  getSuppliers,
  getSupplierById,
};
