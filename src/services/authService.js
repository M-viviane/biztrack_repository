const bcrypt = require("bcrypt");

const prisma = require("../config/prisma");
const {
  ConflictError,
  UnauthorizedError,
} = require("../utils/AppError");
const sessionService = require("./sessionService");

// bcrypt work factor. Older hashes (cost 10) are upgraded on next login.
const BCRYPT_COST = 12;

// The validators already do this; repeated here so the service is safe
// whoever calls it. "  Ana@Shop.COM " and "ana@shop.com" are one account.
const normalizeEmail = (email) => String(email).trim().toLowerCase();

// Compared against when the email is unknown, so a wrong email takes as
// long as a wrong password and does not reveal which emails exist.
let dummyHash;
const getDummyHash = async () => {
  dummyHash ??= await bcrypt.hash("not-a-real-password", BCRYPT_COST);
  return dummyHash;
};

// Never send the password hash or the token version to the client.
const toPublicUser = ({ password: _password, tokenVersion: _tokenVersion, ...user }) => user;

// ===============================
// REGISTER USER
// ===============================

const registerUser = async ({ name, email, password }) => {
  email = normalizeEmail(email);

  // Check if user already exists
  const existingUser = await prisma.users.findUnique({
    where: {
      email
    }
  });

  if (existingUser) {
    throw new ConflictError("Email already exists");
  }

  // Find STAFF role
  const staffRole = await prisma.roles.findFirst({
    where: {
      name: "STAFF"
    }
  });

  // Make sure STAFF role exists
  if (!staffRole) {
    throw new Error("STAFF role not found");
  }

  const hashedPassword = await bcrypt.hash(password, BCRYPT_COST);

  // Create user with STAFF role
  const user = await prisma.users.create({
    data: {
      name,
      email,
      password: hashedPassword,
      role_id: staffRole.id
    },
    include: {
      roles: true
    }
  });

  return toPublicUser(user);
};


// ===============================
// LOGIN USER
// ===============================

const loginUser = async ({ email, password }) => {
  const user = await prisma.users.findUnique({
    where: {
      email: normalizeEmail(email)
    },
    include: {
      roles: true
    }
  });

  // Same work and same message whether the email or the password is wrong.
  const passwordMatch = await bcrypt.compare(
    password,
    user?.password || (await getDummyHash())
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
    await prisma.users.update({
      where: { id: user.id },
      data: { password: await bcrypt.hash(password, BCRYPT_COST) },
    });
  }

  const tokens = await sessionService.startSession(user);

  return {
    user: toPublicUser(user),
    ...tokens,
  };
};

// ===============================
// REFRESH AND LOGOUT
// ===============================

const refresh = ({ refreshToken }) => sessionService.refreshSession(refreshToken);

const logout = ({ refreshToken }) => sessionService.endSession(refreshToken);


module.exports = {
  BCRYPT_COST,
  normalizeEmail,
  registerUser,
  loginUser,
  refresh,
  logout,
};
