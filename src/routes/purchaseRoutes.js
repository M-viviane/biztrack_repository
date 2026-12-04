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

router.delete(
  "/:id",
  authMiddleware,
  roleMiddleware("ADMIN"),
  validate(purchaseRequests.byId),
  purchaseController.deletePurchase,
);

module.exports = router;
