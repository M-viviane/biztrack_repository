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

// LOGIN
const login = async (req, res) => {
  const { email, password } = req.body;

  const result = await authService.loginUser({ email, password });

  res.status(200).json({ 
    data: result 
  });
};

module.exports = {
  register,
  login,
};
