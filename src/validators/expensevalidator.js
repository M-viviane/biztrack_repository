const { z } = require("zod");
const { idParams } = require("./common");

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
  amount: z.coerce
    .number({ message: "Expense amount must be a number" })
    .positive("Expense amount must be greater than 0"),
  expenseDate: z.coerce.date({ message: "Invalid expense date" }).optional(),
});

const updateExpenseSchema = createExpenseSchema.partial();

// Ready to pass to validate()
const expenseRequests = {
  create: { body: createExpenseSchema },
  update: { params: idParams(), body: updateExpenseSchema },
  byId: { params: idParams() },
};

module.exports = {
  EXPENSE_CATEGORIES,
  createExpenseSchema,
  updateExpenseSchema,
  expenseRequests,
};
