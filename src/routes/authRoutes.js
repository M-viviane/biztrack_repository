const express = require("express");

const router = express.Router();
const validate = require("../middleware/validator");
const { authRequests } = require("../validators/authvalidator");
const { loginRateLimit } = require("../middleware/security");

const authController = require("../controllers/authController");

const authMiddleware = require("../middleware/authMiddleware");

const roleMiddleware = require("../middleware/roleMiddleware");

// ===============================
// PUBLIC ROUTES
// ===============================

// No public register: accounts are created by an admin (POST /api/users).

// Login: max 5 attempts per minute per IP + email. The limit runs BEFORE
// validation, so malformed attempts are counted too.
router.post(
  "/login",
  loginRateLimit,
  validate(authRequests.login),
  authController.login
);

// Refresh and logout need no access token (it may already have expired):
// the refresh token in the body proves who the caller is.
router.post("/refresh", validate(authRequests.refresh), authController.refresh);
router.post("/logout", validate(authRequests.logout), authController.logout);

// Change own password. Also allowed while the user still has a temporary
// password from an admin (every other route answers 403 until then).
router.post(
  "/change-password",
  authMiddleware.allowingPasswordChange,
  validate(authRequests.changePassword),
  authController.changePassword
);


// ===============================
// PROTECTED ROUTES
// ===============================

// Test authentication
// (Allowed with a temporary password, so the app can see mustChangePassword.)
router.get(
  "/profile",
  authMiddleware.allowingPasswordChange,
  (req, res) => {
    res.status(200).json({ data: req.user });
  }
);


// ===============================
// ADMIN ROUTE
// ===============================

// Only ADMIN users can access this route
router.get(
  "/admin-test",
  authMiddleware,
  roleMiddleware("ADMIN"),
  (req, res) => {
    res.status(200).json({
      message: "Welcome Admin. You have access to this route.",
      user: req.user
    });
  }
);


// ===============================
// MANAGER ROUTE
// ===============================

// Only MANAGER users can access this route
router.get(
  "/manager-test",
  authMiddleware,
  roleMiddleware("MANAGER"),
  (req, res) => {
    res.status(200).json({
      message: "Welcome Manager. You have access to this route.",
      user: req.user
    });
  }
);


// ===============================
// STAFF ROUTE
// ===============================

// Only STAFF users can access this route
router.get(
  "/staff-test",
  authMiddleware,
  roleMiddleware("STAFF"),
  (req, res) => {
    res.status(200).json({
      message: "Welcome Staff. You have access to this route.",
      user: req.user
    });
  }
);


module.exports = router;