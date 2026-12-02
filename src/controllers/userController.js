const userService = require("../services/userService");
const { NotFoundError } = require("../utils/AppError");

// No try/catch: Express 5 sends thrown errors to the global error handler.

// GET ALL USERS
const getAllUsers = async (req, res) => {
  const users = await userService.getAllUsers();

  res.status(200).json({ data: users });
};

// GET USER BY ID
const getUserById = async (req, res) => {
  const user = await userService.getUserById(req.params.id);

  if (!user) {
    throw new NotFoundError("User not found");
  }

  res.status(200).json({ data: user });
};

// DEACTIVATE USER: revokes all of the user's access immediately.
const deactivateUser = async (req, res) => {
  const user = await userService.deactivateUser(req.params.id, req.user.id);

  res.status(200).json({ data: user });
};

// ACTIVATE USER: lets a deactivated user log in again.
const activateUser = async (req, res) => {
  const user = await userService.activateUser(req.params.id);

  res.status(200).json({ data: user });
};

module.exports = {
  getAllUsers,
  getUserById,
  deactivateUser,
  activateUser,
};
