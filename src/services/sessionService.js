const crypto = require("node:crypto");

const prisma = require("../config/prisma");
const { REFRESH_TOKEN_TTL_DAYS } = require("../config/security");
const { UnauthorizedError } = require("../utils/AppError");
const { ACCESS_TOKEN_TTL_SECONDS, signAccessToken } = require("../utils/jwt");

// Refresh tokens are long random strings (not JWTs). The client keeps the
// token; the database keeps only its SHA-256 hash. SHA-256 (not bcrypt) is
// enough here because the token is 256 random bits, and it lets us look
// the token up directly by its hash.
const newRefreshToken = () => crypto.randomBytes(32).toString("base64url");

const hashToken = (token) =>
  crypto.createHash("sha256").update(token).digest("hex");

const refreshExpiry = () =>
  new Date(Date.now() + REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000);

const sessionExpired = () =>
  new UnauthorizedError("Your session has expired. Please log in again.");

// Saves a new refresh token for the user and returns it with a new
// access token. familyId groups every token issued from one login.
const issueTokens = async (db, user, familyId = crypto.randomUUID()) => {
  const refreshToken = newRefreshToken();

  await db.refreshToken.create({
    data: {
      userId: user.id,
      tokenHash: hashToken(refreshToken),
      familyId,
      expiresAt: refreshExpiry(),
    },
  });

  return {
    accessToken: signAccessToken(user),
    refreshToken,
    expiresIn: ACCESS_TOKEN_TTL_SECONDS,
  };
};

// Ends one login: every token of that family, used or not.
const revokeFamily = (familyId) =>
  prisma.refreshToken.updateMany({
    where: { familyId, revokedAt: null },
    data: { revokedAt: new Date() },
  });

// Ends every login of a user (used when an admin deactivates them).
const revokeAllForUser = (db, userId) =>
  db.refreshToken.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });

// Called at login.
const startSession = (user) => issueTokens(prisma, user);

// POST /auth/refresh: swaps a refresh token for a new pair (rotation).
// Using a token that was already used means it was copied: the whole
// family is revoked, so the thief AND the real user must log in again.
const refreshSession = async (refreshToken) => {
  const stored = await prisma.refreshToken.findUnique({
    where: { tokenHash: hashToken(refreshToken) },
    include: {
      // businessId goes into the new access token. Refresh tokens are not
      // business data (they belong to one user), so this runs without a
      // business in context; the user row comes from the token's own link.
      user: {
        select: {
          id: true,
          isActive: true,
          tokenVersion: true,
          businessId: true,
        },
      },
    },
  });

  if (!stored) {
    throw new UnauthorizedError("Invalid refresh token.");
  }

  if (stored.revokedAt) {
    await revokeFamily(stored.familyId);
    throw new UnauthorizedError(
      "This refresh token was already used. Please log in again.",
    );
  }

  if (stored.expiresAt <= new Date()) {
    throw sessionExpired();
  }

  if (!stored.user.isActive) {
    await revokeFamily(stored.familyId);
    throw new UnauthorizedError("Your account has been deactivated.");
  }

  // Revoke the old token only if nobody else did it first (two requests
  // with the same token at the same moment); then issue the next one.
  const tokens = await prisma.$transaction(async (tx) => {
    const { count } = await tx.refreshToken.updateMany({
      where: { id: stored.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (count === 0) return null;

    return issueTokens(tx, stored.user, stored.familyId);
  });

  if (!tokens) {
    await revokeFamily(stored.familyId);
    throw new UnauthorizedError(
      "This refresh token was already used. Please log in again.",
    );
  }

  return tokens;
};

// POST /auth/logout: ends this login. Unknown or already-revoked tokens
// are ignored, so logging out twice is fine.
const endSession = async (refreshToken) => {
  const stored = await prisma.refreshToken.findUnique({
    where: { tokenHash: hashToken(refreshToken) },
    select: { familyId: true },
  });

  if (stored) {
    await revokeFamily(stored.familyId);
  }
};

module.exports = {
  hashToken,
  startSession,
  refreshSession,
  endSession,
  revokeAllForUser,
};
