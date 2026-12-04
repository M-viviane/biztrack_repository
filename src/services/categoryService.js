const prisma = require("../config/prisma");
const { NotFoundError } = require("../utils/AppError");

// Input is already checked by Zod (src/validators/categoryvalidator.js):
// ids are positive integers, name is non-empty text, unknown fields dropped.

// Only active products are shown inside a category.
const activeProducts = {
  product: {
    where: { isActive: true },
    orderBy: { id: "asc" },
  },
};

const categoryNotFound = () => new NotFoundError("Category not found");

// Runs ONE conditional write on an ACTIVE category, so nothing can retire
// it between a "check" and the "write". If no active category has this id,
// Prisma throws P2025, which becomes a 404.
const writeActiveCategory = async (id, data) => {
  try {
    return await prisma.categories.update({
      where: { id, isActive: true },
      data,
    });
  } catch (error) {
    if (error.code === "P2025") {
      throw categoryNotFound();
    }
    throw error;
  }
};

// =========================
// CREATE CATEGORY
// =========================
const createCategory = async ({ name, description }) => {
  return await prisma.categories.create({
    data: {
      name,
      description: description ?? null,
      created_at: new Date(),
      isActive: true,
    },
  });
};

// =========================
// GET ALL ACTIVE CATEGORIES
// =========================
const getCategories = async () => {
  return await prisma.categories.findMany({
    where: { isActive: true },
    include: activeProducts,
    orderBy: { id: "asc" },
  });
};

// =========================
// GET CATEGORY BY ID
// =========================
const getCategoryById = async (id) => {
  const category = await prisma.categories.findFirst({
    where: { id, isActive: true },
    include: activeProducts,
  });

  if (!category) {
    throw categoryNotFound();
  }

  return category;
};

// =========================
// UPDATE CATEGORY
// =========================
// Only the fields that were sent are changed. Retired categories: 404.
const updateCategory = async (id, data) => writeActiveCategory(id, data);

// =========================
// DELETE CATEGORY (SOFT DELETE)
// =========================
// The row is kept (isActive = false) so products still point to it.
const deleteCategory = async (id) =>
  writeActiveCategory(id, { isActive: false });

module.exports = {
  createCategory,
  getCategories,
  getCategoryById,
  updateCategory,
  deleteCategory,
};
