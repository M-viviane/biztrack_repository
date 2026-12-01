const prisma = require("../config/prisma");
const { NotFoundError } = require("../utils/AppError");

// CREATE SUPPLIER
// Input is already checked by Zod (src/validators/suppliervalidator.js).
const createSupplier = async ({ name, phone, email, address }) => {
  return await prisma.suppliers.create({
    data: {
      name,
      phone,
      email,
      address,
    },
  });
};

// GET ALL SUPPLIERS
const getSuppliers = async () => {
  return await prisma.suppliers.findMany({
    orderBy: {
       id: "asc" 
      },
  });
};

// GET ONE SUPPLIER
const getSupplierById = async (id) => {
  const supplier = await prisma.suppliers.findUnique({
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