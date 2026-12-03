const express = require("express");

const router = express.Router();

const saleController = require("../controllers/saleController");
const authMiddleware = require("../middleware/authMiddleware");
const roleMiddleware = require("../middleware/roleMiddleware");
const validate = require("../middleware/validator");
const { saleRequests } = require("../validators/salevalidator");

// Order on every route: login -> role -> input check -> controller.

router.post(
  "/",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER", "STAFF"),
  validate(saleRequests.create),
  saleController.createSale,
);

router.get(
  "/",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER", "STAFF"),
  saleController.getSales,
);

router.get(
  "/:id",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER", "STAFF"),
  validate(saleRequests.byId),
  saleController.getSaleById,
);

module.exports = router;
