const prisma = require("../config/prisma");
const { UnauthorizedError } = require("../utils/AppError");
const { verifyAccessToken } = require("../utils/jwt");

// What the middleware reads for the logged-in user on every request.
// Exported so tests can recognise this lookup.
const SESSION_USER_SELECT = {
  id: true,
  email: true,
  role_id: true,
  isActive: true,
  tokenVersion: true,
  roles: { select: { name: true } },
};

// Checks the access token, then loads the user from the database so that
// a deactivated user, or a token issued before the admin revoked access
// (old tokenVersion), is refused straight away - not when the token expires.
const authMiddleware = async (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader) {
    throw new UnauthorizedError("Authorization header is required.");
  }

  if (!authHeader.startsWith("Bearer ")) {
    throw new UnauthorizedError("Invalid authorization format. Use Bearer token.");
  }

  const { userId, tokenVersion } = verifyAccessToken(authHeader.slice("Bearer ".length));

  const user = await prisma.users.findUnique({
    where: { id: userId },
    select: SESSION_USER_SELECT,
  });

  if (!user) {
    throw new UnauthorizedError("Your account no longer exists.");
  }

  if (!user.isActive) {
    throw new UnauthorizedError("Your account has been deactivated.");
  }

  if (user.tokenVersion !== tokenVersion) {
    throw new UnauthorizedError("Your session has been revoked. Please log in again.");
  }

  // Same shape as before, so roleMiddleware and controllers are unchanged.
  req.user = {
    id: user.id,
    email: user.email,
    role_id: user.role_id,
    role: user.roles ? user.roles.name : null,
  };

  next();
};

module.exports = authMiddleware;
module.exports.SESSION_USER_SELECT = SESSION_USER_SELECT;
