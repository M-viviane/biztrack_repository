const jwt = require("jsonwebtoken");
const { z } = require("zod");

const { UnauthorizedError } = require("./AppError");

// Access tokens are short-lived (15 minutes) and carry ONLY:
//   sub          - the user id (a string, as the JWT standard says)
//   tokenVersion - must match users.tokenVersion, or the token is refused
//   businessId   - the user's business; must match users.business_id, and
//                  every query of the request is scoped to it (ADR 0005)
// Name, email and role are NOT in the token: the auth middleware loads
// them from the database on every request, so a role change or a
// deactivation takes effect immediately.
const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
const ALGORITHM = "HS256";

const payloadSchema = z.object({
  sub: z.string().regex(/^[1-9]\d*$/),
  tokenVersion: z.number().int().min(0),
  businessId: z.number().int().positive(),
});

const signAccessToken = (user) => {
  if (!Number.isInteger(user.businessId) || user.businessId <= 0) {
    // Never issue a token without a business: it could not be scoped.
    throw new Error("Cannot sign an access token for a user without a business");
  }
  return jwt.sign(
    {
      sub: String(user.id),
      tokenVersion: user.tokenVersion,
      businessId: user.businessId,
    },
    process.env.JWT_SECRET,
    { expiresIn: ACCESS_TOKEN_TTL_SECONDS, algorithm: ALGORITHM },
  );
};

// Returns { userId, tokenVersion, businessId } or throws a 401.
// Tokens issued before businesses existed have no businessId and are
// refused: the client refreshes and gets a new one (nobody is logged out,
// refresh tokens are not JWTs).
const verifyAccessToken = (token) => {
  let payload;
  try {
    payload = jwt.verify(token, process.env.JWT_SECRET, {
      algorithms: [ALGORITHM],
    });
  } catch (error) {
    if (error.name === "TokenExpiredError") {
      throw new UnauthorizedError(
        "Token has expired. Please refresh or log in again.",
      );
    }
    throw new UnauthorizedError("Invalid token.");
  }

  // Old-style tokens (with id/role instead of sub/tokenVersion) are refused.
  const result = payloadSchema.safeParse(payload);
  if (!result.success) {
    throw new UnauthorizedError("Invalid token.");
  }

  return {
    userId: Number(result.data.sub),
    tokenVersion: result.data.tokenVersion,
    businessId: result.data.businessId,
  };
};

module.exports = {
  ACCESS_TOKEN_TTL_SECONDS,
  signAccessToken,
  verifyAccessToken,
};
