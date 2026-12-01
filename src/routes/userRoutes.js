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

module.exports = router;
