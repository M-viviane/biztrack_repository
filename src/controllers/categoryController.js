const categoryService = require("../services/categoryService");
const parseId = require("../utils/parseId");

// No try/catch: Express 5 sends thrown errors to the global error handler.

// CREATE CATEGORY
const createCategory = async (req, res) => {
  const category = await categoryService.createCategory(req.body);

  res.status(201).json({ data: category });
};

// GET ALL CATEGORIES
const getCategories = async (req, res) => {
  const categories = await categoryService.getCategories();

  res.status(200).json({ data: categories });
};

// GET CATEGORY BY ID
const getCategoryById = async (req, res) => {
  const category = await categoryService.getCategoryById(parseId(req.params.id));

  res.status(200).json({ data: category });
};

// UPDATE CATEGORY
const updateCategory = async (req, res) => {
  const category = await categoryService.updateCategory(
    parseId(req.params.id),
    req.body
  );

  res.status(200).json({ data: category });
};

// DELETE CATEGORY (soft delete)
const deleteCategory = async (req, res) => {
  const category = await categoryService.deleteCategory(parseId(req.params.id));

  res.status(200).json({ data: category });
};

module.exports = {
  createCategory,
  getCategories,
  getCategoryById,
  updateCategory,
  deleteCategory,
};
