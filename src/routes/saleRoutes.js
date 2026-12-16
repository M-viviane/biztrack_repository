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
  validate(saleRequests.list),
  saleController.getSales,
);

router.get(
  "/:id",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER", "STAFF"),
  validate(saleRequests.byId),
  saleController.getSaleById,
);

// Corrects a mistake with a visible reversal: the sale stays, marked
// VOIDED, and its stock goes back.
router.post(
  "/:id/void",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER"),
  validate(saleRequests.void),
  saleController.voidSale,
);

// Some units of a sale come back: refund recorded, stock put back.
router.post(
  "/:id/returns",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER"),
  validate(saleRequests.createReturn),
  saleController.createSaleReturn,
);

// Sales have never been deletable; say so with a pointer to /void.
router.delete(
  "/:id",
  authMiddleware,
  validate(saleRequests.byId),
  saleController.deleteSaleNotAllowed,
);

module.exports = router;
