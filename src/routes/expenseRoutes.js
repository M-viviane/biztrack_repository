const express = require("express");

const router = express.Router();

const expenseController = require("../controllers/expenseController");
const authMiddleware = require("../middleware/authMiddleware");
const roleMiddleware = require("../middleware/roleMiddleware");
const validate = require("../middleware/validator");
const { expenseRequests } = require("../validators/expensevalidator");

// Order on every route: login -> role -> input check -> controller.

router.post(
  "/",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER"),
  validate(expenseRequests.create),
  expenseController.createExpense,
);

router.get(
  "/",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER"),
  validate(expenseRequests.list),
  expenseController.getExpenses,
);

router.get(
  "/:id",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER"),
  validate(expenseRequests.byId),
  expenseController.getExpenseById,
);

router.put(
  "/:id",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER"),
  validate(expenseRequests.update),
  expenseController.updateExpense,
);

router.delete(
  "/:id",
  authMiddleware,
  roleMiddleware("ADMIN"),
  validate(expenseRequests.byId),
  expenseController.deleteExpense,
);

module.exports = router;
