const authService = require("../services/authService");

// No try/catch: Express 5 sends thrown errors to the global error handler.
// The body is already checked by Zod (src/validators/authvalidator.js).
// There is no register here: accounts are created by an admin.

// LOGIN: returns the user, a 15-minute access token and a refresh token.
const login = async (req, res) => {
  const { email, password } = req.body;

  const result = await authService.loginUser({ email, password });

  res.status(200).json({
    data: result,
  });
};

// CHANGE PASSWORD: the logged-in user picks a new password (also how a
// temporary password from an admin is replaced). Returns new tokens.
const changePassword = async (req, res) => {
  const tokens = await authService.changePassword({
    userId: req.user.id,
    currentPassword: req.body.currentPassword,
    newPassword: req.body.newPassword,
  });

  res.status(200).json({ data: tokens });
};

// REFRESH: swaps a refresh token for a new access + refresh token pair.
const refresh = async (req, res) => {
  const tokens = await authService.refresh({
    refreshToken: req.body.refreshToken,
  });

  res.status(200).json({ data: tokens });
};

// LOGOUT: revokes the refresh token (and every token from the same login).
const logout = async (req, res) => {
  await authService.logout({ refreshToken: req.body.refreshToken });

  res.status(204).end();
};

module.exports = {
  login,
  changePassword,
  refresh,
  logout,
};
