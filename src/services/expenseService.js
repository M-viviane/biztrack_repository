const prisma = require("../config/prisma");
const { NotFoundError } = require("../utils/AppError");
const { toMoney } = require("../utils/money");

// Input is already checked by Zod (src/validators/expensevalidator.js):
// ids are positive integers, amount is a money string > 0 with at most
// 2 decimals, category is allowed, expenseDate is a Date. This file only
// handles database rules. amount is stored as an exact Decimal.

// Throws 404 if there is no expense with this id.
const findExpenseOrFail = async (id) => {
  const expense = await prisma.expense.findUnique({
    where: { id },
  });

  if (!expense) {
    throw new NotFoundError("Expense not found");
  }

  return expense;
};

// =========================
// CREATE EXPENSE
// =========================
const createExpense = async ({
  title,
  category,
  description,
  amount,
  expenseDate,
}) => {
  return await prisma.expense.create({
    data: {
      title,
      category,
      description: description ?? null,
      amount: toMoney(amount),
      expenseDate: expenseDate ?? new Date(),
    },
  });
};

// =========================
// GET ALL EXPENSES
// =========================
const getExpenses = async () => {
  return await prisma.expense.findMany({
    orderBy: {
      id: "asc",
    },
  });
};

// =========================
// GET EXPENSE BY ID
// =========================
const getExpenseById = async (id) => findExpenseOrFail(id);

// =========================
// UPDATE EXPENSE
// =========================
// Only the fields that were sent are changed.
const updateExpense = async (id, data) => {
  await findExpenseOrFail(id);

  return await prisma.expense.update({
    where: { id },
    data: {
      ...data,
      ...(data.amount !== undefined && { amount: toMoney(data.amount) }),
      // updatedAt is set by Prisma (@updatedAt).
    },
  });
};

// =========================
// DELETE EXPENSE
// =========================
const deleteExpense = async (id) => {
  await findExpenseOrFail(id);

  return await prisma.expense.delete({
    where: { id },
  });
};

module.exports = {
  createExpense,
  getExpenses,
  getExpenseById,
  updateExpense,
  deleteExpense,
};
