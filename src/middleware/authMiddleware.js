const jwt = require("jsonwebtoken");
const { UnauthorizedError } = require("../utils/AppError");

const authMiddleware = (req, res, next) => {
  const authHeader = req.headers.authorization;

  // No Authorization header
  if (!authHeader) {
    return next(new UnauthorizedError("Authorization header is required."));
  }

  // Check Bearer format
  if (!authHeader.startsWith("Bearer ")) {
    return next(
      new UnauthorizedError("Invalid authorization format. Use Bearer token.")
    );
  }

  const token = authHeader.split(" ")[1];

  try {
    // Store user information for other middleware
    req.user = jwt.verify(token, process.env.JWT_SECRET);
  } catch (error) {
    if (error.name === "TokenExpiredError") {
      return next(new UnauthorizedError("Token has expired. Please login again."));
    }

    return next(new UnauthorizedError("Invalid token."));
  }

  next();
};

module.exports = authMiddleware;
