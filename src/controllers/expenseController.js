const expenseService = require("../services/expenseService");
const parseId = require("../utils/parseId");

// No try/catch: Express 5 sends thrown errors to the global error handler.

// CREATE
const createExpense = async (req, res) => {
  const expense = await expenseService.createExpense(req.body);

  res.status(201).json({
     data: expense 
    });
};

// GET ALL
const getExpenses = async (req, res) => {
  const expenses = await expenseService.getExpenses();

  res.status(200).json({
     data: expenses 
    });
};

// GET BY ID
const getExpenseById = async (req, res) => {
  const expense = await expenseService.getExpenseById(parseId(req.params.id));

  res.status(200).json({
     data: expense 
    });
};

// UPDATE
const updateExpense = async (req, res) => {
  const expense = await expenseService.updateExpense(
    parseId(req.params.id),
    req.body
  );

  res.status(200).json({
     data: expense 
    });
};

// DELETE
const deleteExpense = async (req, res) => {
  const expense = await expenseService.deleteExpense(parseId(req.params.id));

  res.status(200).json({
     data: expense 
    });
};

module.exports = {
  createExpense,
  getExpenses,
  getExpenseById,
  updateExpense,
  deleteExpense,
};
