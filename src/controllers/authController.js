const authService = require("../services/authService");

// No try/catch: Express 5 sends thrown errors to the global error handler.
// The body is already checked by Zod (src/validators/authvalidator.js).

// REGISTER
const register = async (req, res) => {
  const { name, email, password } = req.body;

  const user = await authService.registerUser({ name, email, password });

  res.status(201).json({
     data: user
    });
};

// LOGIN: returns the user, a 15-minute access token and a refresh token.
const login = async (req, res) => {
  const { email, password } = req.body;

  const result = await authService.loginUser({ email, password });

  res.status(200).json({
    data: result
  });
};

// REFRESH: swaps a refresh token for a new access + refresh token pair.
const refresh = async (req, res) => {
  const tokens = await authService.refresh({ refreshToken: req.body.refreshToken });

  res.status(200).json({ data: tokens });
};

// LOGOUT: revokes the refresh token (and every token from the same login).
const logout = async (req, res) => {
  await authService.logout({ refreshToken: req.body.refreshToken });

  res.status(204).end();
};

module.exports = {
  register,
  login,
  refresh,
  logout,
};
