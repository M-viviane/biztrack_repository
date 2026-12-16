const express = require("express");

const router = express.Router();

const purchaseController = require("../controllers/purchaseController");
const authMiddleware = require("../middleware/authMiddleware");
const roleMiddleware = require("../middleware/roleMiddleware");
const validate = require("../middleware/validator");
const { purchaseRequests } = require("../validators/purchasevalidator");

// Order on every route: login -> role -> input check -> controller.

router.post(
  "/",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER"),
  validate(purchaseRequests.create),
  purchaseController.createPurchase,
);

router.get(
  "/",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER", "STAFF"),
  validate(purchaseRequests.list),
  purchaseController.getPurchases,
);

router.get(
  "/:id",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER", "STAFF"),
  validate(purchaseRequests.byId),
  purchaseController.getPurchaseById,
);

router.put(
  "/:id",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER"),
  validate(purchaseRequests.update),
  purchaseController.updatePurchase,
);

// Corrects a mistake with a visible reversal: the purchase stays, marked
// VOIDED, and its stock is taken back out.
router.post(
  "/:id/void",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER"),
  validate(purchaseRequests.void),
  purchaseController.voidPurchase,
);

// Purchases are never deleted. This answers 405 with a pointer to /void
// instead of a bare "route not found".
router.delete(
  "/:id",
  authMiddleware,
  validate(purchaseRequests.byId),
  purchaseController.deletePurchaseNotAllowed,
);

module.exports = router;
