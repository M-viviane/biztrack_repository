const express = require("express");

const router = express.Router();

const supplierController = require("../controllers/supplierController");
const authMiddleware = require("../middleware/authMiddleware");
const roleMiddleware = require("../middleware/roleMiddleware");
const validate = require("../middleware/validator");
const { supplierRequests } = require("../validators/suppliervalidator");

// Order on every route: login -> role -> input check -> controller.

router.post(
  "/",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER"),
  validate(supplierRequests.create),
  supplierController.createSupplier,
);

router.get(
  "/",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER", "STAFF"),
  validate(supplierRequests.list),
  supplierController.getSuppliers,
);

router.get(
  "/:id",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER", "STAFF"),
  validate(supplierRequests.byId),
  supplierController.getSupplierById,
);

module.exports = router;
