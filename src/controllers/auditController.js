const auditService = require("../services/auditService");
const { AppError } = require("../utils/AppError");

// No try/catch: Express 5 sends thrown errors to the global error handler.

// LIST (ADMIN): filters and paging are checked by Zod
// (src/validators/auditvalidator.js). Newest first.
const getAuditLogs = async (req, res) => {
  const result = await auditService.getAuditLogs(req.query);

  res.status(200).json({ data: result });
};

// Audit rows are written only by the business actions themselves. Nobody
// can create, change or delete one through the API (and the database
// refuses UPDATE/DELETE on the table too).
const auditLogsAreReadOnly = () => {
  throw new AppError(
    "Audit logs are read-only: they cannot be created, changed or deleted",
    405,
    "METHOD_NOT_ALLOWED",
  );
};

module.exports = {
  getAuditLogs,
  auditLogsAreReadOnly,
};
