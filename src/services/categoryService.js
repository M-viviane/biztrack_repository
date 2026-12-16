const prisma = require("../config/prisma");
const { paginate } = require("../utils/pagination");
const { ConflictError, NotFoundError } = require("../utils/AppError");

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

// Category names are UNIQUE in the database, for active AND retired
// categories. Checked here first, ignoring case ("Drinks" = "drinks"), to
// answer a clear 409. If two requests race past this check, the database
// constraint still refuses the second one (P2002 -> 409 in errorHandler).
const checkNameIsFree = async (name, exceptId) => {
  if (name === undefined) {
    return;
  }

  const existing = await prisma.category.findFirst({
    where: {
      name: { equals: name, mode: "insensitive" },
      ...(exceptId !== undefined && { NOT: { id: exceptId } }),
    },
  });

  if (!existing) {
    return;
  }

  throw new ConflictError(
    existing.isActive
      ? `A category named "${existing.name}" already exists`
      : `A retired category is named "${existing.name}". Choose another name.`,
  );
};

// Runs ONE conditional write on an ACTIVE category, so nothing can retire
// it between a "check" and the "write". If no active category has this id,
// Prisma throws P2025, which becomes a 404.
const writeActiveCategory = async (id, data) => {
  try {
    return await prisma.category.update({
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
// created_at defaults to now() in the database.
const createCategory = async ({ name, description }) => {
  await checkNameIsFree(name);

  return await prisma.category.create({
    data: {
      name,
      description: description ?? null,
      isActive: true,
    },
  });
};

// =========================
// GET ALL ACTIVE CATEGORIES
// =========================
// Active categories, one page; query is checked by Zod (listCategoriesSchema).
const getCategories = async ({ page, limit, sort, order }) =>
  paginate("category", {
    where: { isActive: true },
    include: activeProducts,
    page,
    limit,
    sort,
    order,
  });

// =========================
// GET CATEGORY BY ID
// =========================
const getCategoryById = async (id) => {
  const category = await prisma.category.findFirst({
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
// A new name must not be used by another category (409).
const updateCategory = async (id, data) => {
  await checkNameIsFree(data.name, id);
  return writeActiveCategory(id, data);
};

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
