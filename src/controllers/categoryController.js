const categoryService = require("../services/categoryService");

// No try/catch: Express 5 sends thrown errors to the global error handler.

// CREATE CATEGORY
const createCategory = async (req, res) => {
  const category = await categoryService.createCategory(req.body);

  res.status(201).json({ data: category });
};

// GET ALL CATEGORIES
const getCategories = async (req, res) => {
  // One page: { data, meta: { page, limit, total } }
  res.status(200).json(await categoryService.getCategories(req.query));
};

// GET CATEGORY BY ID
const getCategoryById = async (req, res) => {
  const category = await categoryService.getCategoryById(req.params.id);

  res.status(200).json({ data: category });
};

// UPDATE CATEGORY
const updateCategory = async (req, res) => {
  const category = await categoryService.updateCategory(
    req.params.id,
    req.body,
  );

  res.status(200).json({ data: category });
};

// DELETE CATEGORY (soft delete)
const deleteCategory = async (req, res) => {
  const category = await categoryService.deleteCategory(req.params.id);

  res.status(200).json({ data: category });
};

module.exports = {
  createCategory,
  getCategories,
  getCategoryById,
  updateCategory,
  deleteCategory,
};
