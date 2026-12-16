const prisma = require("../config/prisma");
const { paginate } = require("../utils/pagination");
const { dateRangeFilter } = require("../validators/listQuery");
const { NotFoundError } = require("../utils/AppError");
const requireUserId = require("../utils/requireUserId");
const { toMoney } = require("../utils/money");
const { lockExpense } = require("./recordLocks");
const {
  changedFields,
  expenseSnapshot,
  hasChanges,
  recordAudit,
} = require("./auditService");

// Input is already checked by Zod (src/validators/expensevalidator.js):
// ids are positive integers, amount is a money string > 0 with at most
// 2 decimals, category is allowed, expenseDate is a Date. This file only
// handles database rules. amount is stored as an exact Decimal.
//
// Every change is written together with its EXPENSE audit row, in one
// transaction. actor = { id, ip } of the logged-in user
// (auditService.actorFromRequest). Deleting an expense still removes the
// row, but its audit row keeps a full copy of it in "before".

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
const createExpense = async (
  { title, category, description, amount, expenseDate },
  actor,
) => {
  requireUserId(actor && actor.id, "record an expense");

  return prisma.$transaction(async (tx) => {
    const expense = await tx.expense.create({
      data: {
        title,
        category,
        description: description ?? null,
        amount: toMoney(amount),
        expenseDate: expenseDate ?? new Date(),
      },
    });

    await recordAudit(tx, {
      actor,
      action: "CREATE",
      entity: "EXPENSE",
      entityId: expense.id,
      after: expenseSnapshot(expense),
    });

    return expense;
  });
};

// =========================
// GET ALL EXPENSES
// =========================
// One page; query is checked by Zod (listExpensesSchema).
const getExpenses = async ({ page, limit, sort, order, startDate, endDate }) => {
  const where = {};
  const expenseDate = dateRangeFilter(startDate, endDate);
  if (expenseDate) where.expenseDate = expenseDate;

  return paginate("expense", { where, page, limit, sort, order });
};

// =========================
// GET EXPENSE BY ID
// =========================
const getExpenseById = async (id) => findExpenseOrFail(id);

// =========================
// UPDATE EXPENSE
// =========================
// Only the fields that were sent are changed. The audit row holds only the
// fields whose value really changed; if none did, no row is written.
const updateExpense = async (id, data, actor) => {
  requireUserId(actor && actor.id, "update an expense");

  return prisma.$transaction(async (tx) => {
    // 404 if missing; the lock makes "before" exactly what is replaced.
    await lockExpense(tx, id);
    const before = await tx.expense.findUnique({ where: { id } });

    const expense = await tx.expense.update({
      where: { id },
      data: {
        ...data,
        ...(data.amount !== undefined && { amount: toMoney(data.amount) }),
        // updatedAt is set by Prisma (@updatedAt).
      },
    });

    const changes = changedFields(before, expense, Object.keys(data));
    if (hasChanges(changes)) {
      await recordAudit(tx, {
        actor,
        action: "UPDATE",
        entity: "EXPENSE",
        entityId: id,
        before: changes.before,
        after: changes.after,
      });
    }

    return expense;
  });
};

// =========================
// DELETE EXPENSE
// =========================
// The row is removed (expenses are not voided); the audit row keeps what
// it was.
const deleteExpense = async (id, actor) => {
  requireUserId(actor && actor.id, "delete an expense");

  return prisma.$transaction(async (tx) => {
    await lockExpense(tx, id);

    const expense = await tx.expense.delete({
      where: { id },
    });

    await recordAudit(tx, {
      actor,
      action: "DELETE",
      entity: "EXPENSE",
      entityId: id,
      before: expenseSnapshot(expense),
    });

    return expense;
  });
};

module.exports = {
  createExpense,
  getExpenses,
  getExpenseById,
  updateExpense,
  deleteExpense,
};
