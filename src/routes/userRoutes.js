const express = require("express");

const router = express.Router();

const userController = require("../controllers/userController");
const authMiddleware = require("../middleware/authMiddleware");
const roleMiddleware = require("../middleware/roleMiddleware");
const validate = require("../middleware/validator");
const { userRequests } = require("../validators/uservalidator");

// User management: ADMIN only. (This replaces /api/admin/users.)
// Order on every route: login -> role -> input check -> controller.
// (Listed on each route so test/authCoverage.test.js can check it.)
const adminOnly = [authMiddleware, roleMiddleware("ADMIN")];

// LIST USERS
router.get(
  "/",
  ...adminOnly,
  validate(userRequests.list),
  userController.getAllUsers,
);

// CREATE USER: body { name, email, role }; returns a temporary password.
router.post(
  "/",
  ...adminOnly,
  validate(userRequests.create),
  userController.createUser,
);

// GET USER BY ID
router.get(
  "/:id",
  ...adminOnly,
  validate(userRequests.byId),
  userController.getUserById,
);

// CHANGE ROLE: body { role }. Applies on the user's next request.
router.patch(
  "/:id/role",
  ...adminOnly,
  validate(userRequests.changeRole),
  userController.changeRole,
);

// DEACTIVATE USER: the person can no longer use the system, effective
// immediately (their tokens stop working on the next request).
router.patch(
  "/:id/deactivate",
  ...adminOnly,
  validate(userRequests.byId),
  userController.deactivateUser,
);

// ACTIVATE USER: lets them log in again.
router.patch(
  "/:id/activate",
  ...adminOnly,
  validate(userRequests.byId),
  userController.activateUser,
);

// FORCE PASSWORD RESET: new temporary password, logged out everywhere.
router.post(
  "/:id/reset-password",
  ...adminOnly,
  validate(userRequests.byId),
  userController.resetPassword,
);

module.exports = router;
