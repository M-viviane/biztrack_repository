const { z } = require("zod");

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
  description: z.string().trim().optional(),
  amount: z.coerce
    .number()
    .finite()
    .positive("Expense amount must be greater than 0"),
  expenseDate: z.coerce.date({ message: "Invalid expense date" }).optional(),
});

const updateExpenseSchema = createExpenseSchema.partial();

module.exports = {
  EXPENSE_CATEGORIES,
  createExpenseSchema,
  updateExpenseSchema,
};
