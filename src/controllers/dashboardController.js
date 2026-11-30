const dashboardService = require("../services/dashboardService");

// No try/catch: Express 5 sends thrown errors to the global error handler.

const getDashboard = async (req, res) => {
  const dashboard = await dashboardService.getDashboard();

  res.status(200).json({
     data: dashboard 
    });
};

module.exports = {
  getDashboard,
};
