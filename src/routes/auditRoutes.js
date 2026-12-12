const express = require("express");

const router = express.Router();

const auditController = require("../controllers/auditController");
const authMiddleware = require("../middleware/authMiddleware");
const roleMiddleware = require("../middleware/roleMiddleware");
const validate = require("../middleware/validator");
const { auditRequests } = require("../validators/auditvalidator");

// The audit log: ADMIN only.
// Order on every route: login -> role -> input check -> controller.

// LIST: ?actorId=&action=&entity=&entityId=&from=&to=&page=&pageSize=
router.get(
  "/",
  authMiddleware,
  roleMiddleware("ADMIN"),
  validate(auditRequests.list),
  auditController.getAuditLogs,
);

// Read-only: every way of writing answers 405 (after login and role, so
// nobody else learns anything about the log).
for (const method of ["post", "put", "patch", "delete"]) {
  router[method](
    "/",
    authMiddleware,
    roleMiddleware("ADMIN"),
    auditController.auditLogsAreReadOnly,
  );
}

for (const method of ["put", "patch", "delete"]) {
  router[method](
    "/:id",
    authMiddleware,
    roleMiddleware("ADMIN"),
    validate(auditRequests.byId),
    auditController.auditLogsAreReadOnly,
  );
}

module.exports = router;
