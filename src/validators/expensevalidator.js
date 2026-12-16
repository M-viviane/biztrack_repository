const { z } = require("zod");
const { listQuery } = require("./listQuery");
const { idParams, money } = require("./common");

const EXPENSE_CATEGORIES = [
  "RENT",
  "ELECTRICITY",
  "TRANSPORT",
  "INTERNET",
  "OTHER",
];

const createExpenseSchema = z.object({
  title: z
    .string()
    .trim()
    .min(1, "Expense title is required")
    .max(150, "Expense title must not exceed 150 characters"),
  category: z.enum(EXPENSE_CATEGORIES, {
    message: `Category must be one of ${EXPENSE_CATEGORIES.join(", ")}`,
  }),
  description: z.string().trim().max(500).optional(),
  amount: money("Expense amount", { positive: true }),
  expenseDate: z.coerce.date({ message: "Invalid expense date" }).optional(),
});

const updateExpenseSchema = createExpenseSchema.partial();

// Ready to pass to validate()
// Query of GET /api/expenses. startDate / endDate filter on expenseDate.
const listExpensesSchema = listQuery({
  sortFields: ["id", "expenseDate", "amount", "title"],
  defaultSort: "id",
  defaultOrder: "asc",
  dateRange: true,
});

const expenseRequests = {
  list: { query: listExpensesSchema },
  create: { body: createExpenseSchema },
  update: { params: idParams(), body: updateExpenseSchema },
  byId: { params: idParams() },
};

module.exports = {
  listExpensesSchema,
  EXPENSE_CATEGORIES,
  createExpenseSchema,
  updateExpenseSchema,
  expenseRequests,
};
