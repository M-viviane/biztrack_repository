const prisma = require("../config/prisma");
const { runAsSystem, runWithBusiness } = require("../config/tenantContext");
const { AppError, UnauthorizedError } = require("../utils/AppError");
const { verifyAccessToken } = require("../utils/jwt");

// What the middleware reads for the logged-in user on every request.
// Exported so tests can recognise this lookup.
const SESSION_USER_SELECT = {
  id: true,
  email: true,
  role_id: true,
  isActive: true,
  tokenVersion: true,
  mustChangePassword: true,
  businessId: true,
  roles: { select: { name: true } },
};

// Checks the access token, then loads the user from the database so that
// a deactivated user, or a token issued before the admin revoked access
// (old tokenVersion), is refused straight away - not when the token expires.
//
// A user whose password was set by an admin (mustChangePassword) is refused
// with 403 PASSWORD_CHANGE_REQUIRED everywhere except the few routes that
// use authMiddleware.allowingPasswordChange (change password, profile).
const authenticate =
  ({ allowPendingPasswordChange = false } = {}) =>
  async (req, res, next) => {
    const authHeader = req.headers.authorization;

    if (!authHeader) {
      throw new UnauthorizedError("Authorization header is required.");
    }

    if (!authHeader.startsWith("Bearer ")) {
      throw new UnauthorizedError(
        "Invalid authorization format. Use Bearer token.",
      );
    }

    const { userId, tokenVersion, businessId } = verifyAccessToken(
      authHeader.slice("Bearer ".length),
    );

    // The business is not known until the user is loaded, so this one
    // lookup (by the id in the signed token) is not business-scoped.
    const user = await runAsSystem("auth: load the session user", async () =>
      prisma.user.findUnique({
        where: { id: userId },
        select: SESSION_USER_SELECT,
      }),
    );

    if (!user) {
      throw new UnauthorizedError("Your account no longer exists.");
    }

    if (!user.isActive) {
      throw new UnauthorizedError("Your account has been deactivated.");
    }

    if (user.tokenVersion !== tokenVersion) {
      throw new UnauthorizedError(
        "Your session has been revoked. Please log in again.",
      );
    }

    // The token's business must be the user's business. The token is
    // signed, so this only fails for a token of a user who was moved to
    // another business (or a forged one): either way, log in again.
    if (user.businessId !== businessId) {
      throw new UnauthorizedError(
        "Your session is not valid for your business. Please log in again.",
      );
    }

    if (user.mustChangePassword && !allowPendingPasswordChange) {
      throw new AppError(
        "You must change your password first (POST /api/auth/change-password).",
        403,
        "PASSWORD_CHANGE_REQUIRED",
      );
    }

    // Same shape as before (plus businessId), so roleMiddleware and
    // controllers are unchanged.
    req.user = {
      id: user.id,
      email: user.email,
      role_id: user.role_id,
      role: user.roles ? user.roles.name : null,
      mustChangePassword: user.mustChangePassword,
      businessId: user.businessId,
    };

    // Everything after this (role check, validation, controller, services,
    // every Prisma query) runs inside this user's business and cannot see
    // another one. The business comes only from the verified token and the
    // user's row, never from the request body, query or URL.
    return runWithBusiness(user.businessId, () => next());
  };

const authMiddleware = authenticate();

// For the routes a user with a temporary password may still call.
authMiddleware.allowingPasswordChange = authenticate({
  allowPendingPasswordChange: true,
});

module.exports = authMiddleware;
module.exports.SESSION_USER_SELECT = SESSION_USER_SELECT;
