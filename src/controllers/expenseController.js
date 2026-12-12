const expenseService = require("../services/expenseService");
const { actorFromRequest } = require("../services/auditService");

// No try/catch: Express 5 sends thrown errors to the global error handler.
// Changes are audited as the logged-in user (actorFromRequest).

// CREATE
const createExpense = async (req, res) => {
  const expense = await expenseService.createExpense(
    req.body,
    actorFromRequest(req),
  );

  res.status(201).json({
    data: expense,
  });
};

// GET ALL
const getExpenses = async (req, res) => {
  const expenses = await expenseService.getExpenses();

  res.status(200).json({
    data: expenses,
  });
};

// GET BY ID
const getExpenseById = async (req, res) => {
  const expense = await expenseService.getExpenseById(req.params.id);

  res.status(200).json({
    data: expense,
  });
};

// UPDATE
const updateExpense = async (req, res) => {
  const expense = await expenseService.updateExpense(
    req.params.id,
    req.body,
    actorFromRequest(req),
  );

  res.status(200).json({
    data: expense,
  });
};

// DELETE
const deleteExpense = async (req, res) => {
  const expense = await expenseService.deleteExpense(
    req.params.id,
    actorFromRequest(req),
  );

  res.status(200).json({
    data: expense,
  });
};

module.exports = {
  createExpense,
  getExpenses,
  getExpenseById,
  updateExpense,
  deleteExpense,
};
