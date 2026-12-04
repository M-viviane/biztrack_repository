const prisma = require("../config/prisma");
const { AppError, ConflictError, NotFoundError } = require("../utils/AppError");
const {
  generateTemporaryPassword,
  hashPassword,
} = require("../utils/password");
const { revokeAllForUser } = require("./sessionService");

// User management is ADMIN-only (see src/routes/userRoutes.js).
// This replaces the old /api/admin/users endpoint.

// What the API shows about a user (never the password or tokenVersion).
const PUBLIC_USER_SELECT = {
  id: true,
  name: true,
  email: true,
  role_id: true,
  isActive: true,
  mustChangePassword: true,
  created_at: true,
  updated_at: true,
  roles: {
    select: {
      id: true,
      name: true,
      description: true,
    },
  },
};

// Prisma P2025 (no row to update) -> 404 with a clear message.
const updateUser = async (db, id, data) => {
  try {
    return await db.users.update({
      where: { id },
      data,
      select: PUBLIC_USER_SELECT,
    });
  } catch (error) {
    if (error.code === "P2025") throw new NotFoundError("User not found");
    throw error;
  }
};

// roles.name is not unique in the database, so look it up by name.
const findRole = async (name) => {
  const role = await prisma.roles.findFirst({ where: { name } });
  if (!role) {
    throw new AppError(
      `Role ${name} is not set up. Run npm run db:seed.`,
      500,
      "INTERNAL_ERROR",
    );
  }
  return role;
};

// ======================================
// LIST AND READ
// ======================================
const getAllUsers = async () => {
  return await prisma.users.findMany({
    select: PUBLIC_USER_SELECT,
    orderBy: {
      id: "asc",
    },
  });
};

// id is already a positive integer (checked by Zod in the route).
const getUserById = async (id) => {
  const user = await prisma.users.findUnique({
    where: {
      id,
    },
    select: PUBLIC_USER_SELECT,
  });

  return user;
};

// ======================================
// CREATE A USER
// ======================================

// The server makes a temporary password and returns it ONCE, for the admin
// to hand over. The user must replace it at first login.
// A duplicate email is a 409 (Prisma P2002, see errorHandler).
const createUser = async ({ name, email, role }) => {
  const { id: roleId } = await findRole(role);
  const temporaryPassword = generateTemporaryPassword();

  const user = await prisma.users.create({
    data: {
      name,
      email: String(email).trim().toLowerCase(),
      password: await hashPassword(temporaryPassword),
      role_id: roleId,
      mustChangePassword: true,
    },
    select: PUBLIC_USER_SELECT,
  });

  return { user, temporaryPassword };
};

// ======================================
// CHANGE A ROLE
// ======================================

// Applies on the user's next request (the role is read from the database
// on every request). An admin cannot change their own role, so there is
// always at least one admin: the one making changes.
const changeRole = async (id, role, actingUserId) => {
  if (id === actingUserId) {
    throw new ConflictError("You cannot change your own role");
  }

  const { id: roleId } = await findRole(role);
  return updateUser(prisma, id, { role_id: roleId });
};

// ======================================
// REVOKE / RESTORE ACCESS
// ======================================

// Deactivating takes effect at once, in one transaction:
//  - isActive = false        -> login and refresh are refused
//  - tokenVersion + 1        -> every access token already issued is refused
//  - refresh tokens revoked  -> no new access tokens can be obtained
const deactivateUser = async (id, actingUserId) => {
  if (id === actingUserId) {
    throw new ConflictError("You cannot deactivate your own account");
  }

  return prisma.$transaction(async (tx) => {
    const user = await updateUser(tx, id, {
      isActive: false,
      tokenVersion: { increment: 1 },
    });
    await revokeAllForUser(tx, id);
    return user;
  });
};

// Lets the person log in again. Old tokens stay invalid: they must log in.
const activateUser = (id) => updateUser(prisma, id, { isActive: true });

// ======================================
// FORCE A PASSWORD RESET
// ======================================

// Replaces the password with a new temporary one (returned ONCE), logs the
// user out everywhere, and makes them choose a new password at next login.
// Admins change their own password with POST /api/auth/change-password.
const resetPassword = async (id, actingUserId) => {
  if (id === actingUserId) {
    throw new ConflictError(
      "Use POST /api/auth/change-password to change your own password",
    );
  }

  const temporaryPassword = generateTemporaryPassword();
  const password = await hashPassword(temporaryPassword);

  const user = await prisma.$transaction(async (tx) => {
    const row = await updateUser(tx, id, {
      password,
      mustChangePassword: true,
      tokenVersion: { increment: 1 },
    });
    await revokeAllForUser(tx, id);
    return row;
  });

  return { user, temporaryPassword };
};

// ======================================
// EXPORT FUNCTIONS
// ======================================
module.exports = {
  getAllUsers,
  getUserById,
  createUser,
  changeRole,
  deactivateUser,
  activateUser,
  resetPassword,
};
