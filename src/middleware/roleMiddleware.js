const { UnauthorizedError, ForbiddenError } = require("../utils/AppError");

const roleMiddleware = (...allowedRoles) => {
  return (req, res, next) => {
    // Check if user is authenticated
    if (!req.user) {
      return next(new UnauthorizedError("Unauthorized. Please login first."));
    }

    // Check if user's role is allowed
    if (!allowedRoles.includes(req.user.role)) {
      return next(
        new ForbiddenError("Access denied. You do not have permission."),
      );
    }

    next();
  };
};

module.exports = roleMiddleware;
