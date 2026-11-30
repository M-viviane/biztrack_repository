const adminService = require("../services/adminService");

// No try/catch: Express 5 sends thrown errors to the global error handler.

// GET ALL USERS
const getAllUsers = async (req, res) => {
  const users = await adminService.getAllUsers();

  res.status(200).json({
     data: users 
    });
};

module.exports = {
  getAllUsers,
};
