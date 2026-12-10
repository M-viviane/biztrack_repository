const reportService = require("../services/reportService");

// No try/catch: Express 5 sends thrown errors to the global error handler.

// SALES SUMMARY
const getSalesSummary = async (req, res) => {
  const summary = await reportService.getSalesSummary();

  res.status(200).json({
    data: summary,
  });
};

// EXPENSE SUMMARY
const getExpenseSummary = async (req, res) => {
  const summary = await reportService.getExpenseSummary();

  res.status(200).json({
    data: summary,
  });
};

// REVENUE
const getRevenue = async (req, res) => {
  const { revenue, grossSales, returns } = await reportService.getRevenue();

  res.status(200).json({
    data: { revenue, grossSales, returns },
  });
};

// PROFIT
const getProfit = async (req, res) => {
  const {
    revenue,
    grossSales,
    returns,
    totalExpenses,
    profit,
    costOfGoodsSold,
    grossProfit,
    salesLinesWithoutCost,
  } = await reportService.getProfit();

  res.status(200).json({
    data: {
      revenue,
      grossSales,
      returns,
      totalExpenses,
      profit,
      costOfGoodsSold,
      grossProfit,
      salesLinesWithoutCost,
    },
  });
};

module.exports = {
  getSalesSummary,
  getExpenseSummary,
  getRevenue,
  getProfit,
};
