const express = require("express");

const router = express.Router();

const categoryController = require("../controllers/categoryController");
const authMiddleware = require("../middleware/authMiddleware");
const roleMiddleware = require("../middleware/roleMiddleware");
const validate = require("../middleware/validator");
const { categoryRequests } = require("../validators/categoryvalidator");

// Order on every route: login -> role -> input check -> controller.
// Same roles as products: ADMIN and MANAGER manage, only ADMIN deletes.

// GET ALL ACTIVE CATEGORIES
router.get(
  "/",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER"),
  validate(categoryRequests.list),
  categoryController.getCategories,
);

// GET ONE CATEGORY
router.get(
  "/:id",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER"),
  validate(categoryRequests.byId),
  categoryController.getCategoryById,
);

// CREATE CATEGORY
router.post(
  "/",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER"),
  validate(categoryRequests.create),
  categoryController.createCategory,
);

// UPDATE CATEGORY
router.put(
  "/:id",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER"),
  validate(categoryRequests.update),
  categoryController.updateCategory,
);

// DELETE CATEGORY (soft delete: it is retired, not removed)
router.delete(
  "/:id",
  authMiddleware,
  roleMiddleware("ADMIN"),
  validate(categoryRequests.byId),
  categoryController.deleteCategory,
);

module.exports = router;
