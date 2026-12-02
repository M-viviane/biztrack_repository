
const prisma = require("../config/prisma");
const { ConflictError, NotFoundError } = require("../utils/AppError");
const { revokeAllForUser } = require("./sessionService");

// What the API shows about a user (never the password or tokenVersion).
const PUBLIC_USER_SELECT = {
  id: true,
  name: true,
  email: true,
  role_id: true,
  isActive: true,
  created_at: true,
  roles: {
    select: {
      id: true,
      name: true,
    },
  },
};

// ======================================
// GET ALL USERS
// ======================================
const getAllUsers = async () => {
  return await prisma.users.findMany({
    select: PUBLIC_USER_SELECT,
    orderBy: {
      id: "asc",
    },
  });
};

// ======================================
// GET USER BY ID
// ======================================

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
// REVOKE / RESTORE ACCESS (ADMIN)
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
    let user;
    try {
      user = await tx.users.update({
        where: { id },
        data: { isActive: false, tokenVersion: { increment: 1 } },
        select: PUBLIC_USER_SELECT,
      });
    } catch (error) {
      if (error.code === "P2025") throw new NotFoundError("User not found");
      throw error;
    }

    await revokeAllForUser(tx, id);
    return user;
  });
};

// Lets the person log in again. Old tokens stay invalid: they must log in.
const activateUser = async (id) => {
  try {
    return await prisma.users.update({
      where: { id },
      data: { isActive: true },
      select: PUBLIC_USER_SELECT,
    });
  } catch (error) {
    if (error.code === "P2025") throw new NotFoundError("User not found");
    throw error;
  }
};


// ======================================
// EXPORT FUNCTIONS
// ======================================
module.exports = {
  getAllUsers,
  getUserById,
  deactivateUser,
  activateUser,
};

