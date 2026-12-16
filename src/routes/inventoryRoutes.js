const express = require("express");

const router = express.Router();

const inventoryController = require("../controllers/inventoryController");
const authMiddleware = require("../middleware/authMiddleware");
const roleMiddleware = require("../middleware/roleMiddleware");
const validate = require("../middleware/validator");
const { inventoryRequests } = require("../validators/inventoryvalidator");

// Order on every route: login -> role -> input check -> controller.

// Stock IN
router.post(
  "/stock-in",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER"),
  validate(inventoryRequests.stockMovement),
  inventoryController.stockIn,
);

// Stock OUT
router.post(
  "/stock-out",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER"),
  validate(inventoryRequests.stockMovement),
  inventoryController.stockOut,
);

// Current inventory
router.get(
  "/",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER", "STAFF"),
  validate(inventoryRequests.list),
  inventoryController.getInventory,
);

// Inventory by product
router.get(
  "/product/:productId",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER", "STAFF"),
  validate(inventoryRequests.byProduct),
  inventoryController.getInventoryByProduct,
);

// All stock movements
router.get(
  "/movements",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER", "STAFF"),
  validate(inventoryRequests.movements),
  inventoryController.getMovements,
);

// Stock movements of one product
router.get(
  "/movements/product/:productId",
  authMiddleware,
  roleMiddleware("ADMIN", "MANAGER", "STAFF"),
  validate(inventoryRequests.movementsByProduct),
  inventoryController.getMovementsByProduct,
);

module.exports = router;
