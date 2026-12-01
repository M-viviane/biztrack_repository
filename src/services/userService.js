
const prisma = require("../config/prisma");

// ======================================
// GET ALL USERS
// ======================================
const getAllUsers = async () => {
  return await prisma.users.findMany({
    select: {
      id: true,
      name: true,
      email: true,
      role_id: true,
      created_at: true,

      roles: {
        select: {
          id: true,
          name: true,
        },
      },
    },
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
    select: {
      id: true,
      name: true,
      email: true,
      role_id: true,
      created_at: true,
      roles: {
        select: {
          id: true,
          name: true,
        },
      },
    },
  });

  return user;
};


// ======================================
// EXPORT FUNCTIONS
// ======================================
module.exports = {
  getAllUsers,
  getUserById,
};

