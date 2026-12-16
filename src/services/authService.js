const bcrypt = require("bcrypt");

const prisma = require("../config/prisma");
const { runAsSystem } = require("../config/tenantContext");
const { AppError, UnauthorizedError } = require("../utils/AppError");
const { BCRYPT_COST, hashPassword } = require("../utils/password");
const sessionService = require("./sessionService");

// Accounts are created by an admin (POST /api/users) or by the seed script
// (the first ADMIN). There is no public sign-up.

// The validators already do this; repeated here so the service is safe
// whoever calls it. "  Ana@Shop.COM " and "ana@shop.com" are one account.
const normalizeEmail = (email) => String(email).trim().toLowerCase();

// Compared against when the email is unknown, so a wrong email takes as
// long as a wrong password and does not reveal which emails exist.
let dummyHash;
const getDummyHash = async () => {
  dummyHash ??= await hashPassword("not-a-real-password");
  return dummyHash;
};

// Never send the password hash or the token version to the client.
const toPublicUser = ({
  password: _password,
  tokenVersion: _tokenVersion,
  ...user
}) => user;

// ===============================
// LOGIN USER
// ===============================

// Login is the one place a user is found before their business is known:
// emails are unique across all businesses, so the lookup (and the hash
// upgrade below) run in system mode, and the token then carries the
// user's own businessId.
const LOGIN_REASON = "auth: log in by email";

const loginUser = async ({ email, password }) => {
  const user = await runAsSystem(LOGIN_REASON, () =>
    prisma.user.findUnique({
      where: {
        email: normalizeEmail(email),
      },
      include: {
        roles: true,
      },
    }),
  );

  // Same work and same message whether the email or the password is wrong.
  const passwordMatch = await bcrypt.compare(
    password,
    user?.password || (await getDummyHash()),
  );

  if (!user || !user.password || !passwordMatch) {
    throw new UnauthorizedError("Invalid email or password");
  }

  // Checked after the password, so this message only reaches the owner.
  if (!user.isActive) {
    throw new UnauthorizedError("Your account has been deactivated.");
  }

  // Upgrade an old, weaker hash now that we know the password.
  if (bcrypt.getRounds(user.password) < BCRYPT_COST) {
    const newHash = await hashPassword(password);
    await runAsSystem(LOGIN_REASON, () =>
      prisma.user.update({
        where: { id: user.id, businessId: user.businessId },
        data: { password: newHash },
      }),
    );
  }

  const tokens = await sessionService.startSession(user);

  // user.mustChangePassword tells the app to show "choose a new password".
  return {
    user: toPublicUser(user),
    ...tokens,
  };
};

// ===============================
// CHANGE OWN PASSWORD
// ===============================

// Also how a user replaces a temporary password from an admin.
// Every other session of this user is ended (tokenVersion + 1, refresh
// tokens revoked); this device gets a fresh pair of tokens.
const changePassword = async ({ userId, currentPassword, newPassword }) => {
  const user = await prisma.user.findUnique({ where: { id: userId } });

  if (
    !user ||
    !user.password ||
    !(await bcrypt.compare(currentPassword, user.password))
  ) {
    // 400, not 401: the user IS logged in, the typed password is just wrong.
    throw new AppError("Current password is incorrect", 400, "BAD_REQUEST", {
      field: "currentPassword",
    });
  }

  const newHash = await hashPassword(newPassword);

  const updated = await prisma.$transaction(async (tx) => {
    const row = await tx.user.update({
      where: { id: userId },
      data: {
        password: newHash,
        mustChangePassword: false,
        tokenVersion: { increment: 1 },
      },
    });
    await sessionService.revokeAllForUser(tx, userId);
    return row;
  });

  return sessionService.startSession(updated);
};

// ===============================
// REFRESH AND LOGOUT
// ===============================

const refresh = ({ refreshToken }) =>
  sessionService.refreshSession(refreshToken);

const logout = ({ refreshToken }) => sessionService.endSession(refreshToken);

module.exports = {
  BCRYPT_COST,
  normalizeEmail,
  toPublicUser,
  loginUser,
  changePassword,
  refresh,
  logout,
};
