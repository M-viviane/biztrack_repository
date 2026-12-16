const userService = require("../services/userService");
const { NotFoundError } = require("../utils/AppError");
const { actorFromRequest } = require("../services/auditService");

// No try/catch: Express 5 sends thrown errors to the global error handler.
// Every route here is ADMIN-only and its input is checked by Zod.
// Changes are audited as the logged-in admin (actorFromRequest).

// GET ALL USERS
const getAllUsers = async (req, res) => {
  // One page: { data, meta: { page, limit, total } }
  res.status(200).json(await userService.getAllUsers(req.query));
};

// GET USER BY ID
const getUserById = async (req, res) => {
  const user = await userService.getUserById(req.params.id);

  if (!user) {
    throw new NotFoundError("User not found");
  }

  res.status(200).json({ data: user });
};

// CREATE USER: returns the user and a one-time temporary password.
const createUser = async (req, res) => {
  const result = await userService.createUser(req.body, actorFromRequest(req));

  res.status(201).json({ data: result });
};

// CHANGE ROLE
const changeRole = async (req, res) => {
  const user = await userService.changeRole(
    req.params.id,
    req.body.role,
    actorFromRequest(req),
  );

  res.status(200).json({ data: user });
};

// DEACTIVATE USER: revokes all of the user's access immediately.
const deactivateUser = async (req, res) => {
  const user = await userService.deactivateUser(
    req.params.id,
    actorFromRequest(req),
  );

  res.status(200).json({ data: user });
};

// ACTIVATE USER: lets a deactivated user log in again.
const activateUser = async (req, res) => {
  const user = await userService.activateUser(
    req.params.id,
    actorFromRequest(req),
  );

  res.status(200).json({ data: user });
};

// FORCE PASSWORD RESET: returns a one-time temporary password.
const resetPassword = async (req, res) => {
  const result = await userService.resetPassword(
    req.params.id,
    actorFromRequest(req),
  );

  res.status(200).json({ data: result });
};

module.exports = {
  getAllUsers,
  getUserById,
  createUser,
  changeRole,
  deactivateUser,
  activateUser,
  resetPassword,
};
