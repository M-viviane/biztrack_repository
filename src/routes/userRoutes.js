const express = require("express");

const router = express.Router();

const userController = require("../controllers/userController");
const authMiddleware = require("../middleware/authMiddleware");
const roleMiddleware = require("../middleware/roleMiddleware");
const validate = require("../middleware/validator");
const { userRequests } = require("../validators/uservalidator");

// Order on every route: login -> role -> input check -> controller.

// GET ALL USERS (ADMIN only)
router.get(
  "/",
  authMiddleware,
  roleMiddleware("ADMIN"),
  userController.getAllUsers
);

// GET USER BY ID (ADMIN only)
router.get(
  "/:id",
  authMiddleware,
  roleMiddleware("ADMIN"),
  validate(userRequests.byId),
  userController.getUserById
);

// DEACTIVATE USER (ADMIN only): the person can no longer use the system,
// effective immediately (their tokens stop working on the next request).
router.patch(
  "/:id/deactivate",
  authMiddleware,
  roleMiddleware("ADMIN"),
  validate(userRequests.byId),
  userController.deactivateUser
);

// ACTIVATE USER (ADMIN only): lets them log in again.
router.patch(
  "/:id/activate",
  authMiddleware,
  roleMiddleware("ADMIN"),
  validate(userRequests.byId),
  userController.activateUser
);

module.exports = router;
