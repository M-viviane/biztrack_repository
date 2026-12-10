const prisma = require("../config/prisma");
const {
  formatMoney,
  lineTotal,
  sumMoney,
  toMoney,
} = require("../utils/money");

// Money is added with Decimal (never JS floats) and returned as a string
// with exactly 2 decimals, e.g. "1500.00". See docs/adr/0001-money-as-decimal.md.

// Prisma's _sum is null when there are no rows.
const moneyOrZero = (value) => toMoney(value ?? 0);

// =========================
// SALES SUMMARY
// =========================
const getSalesSummary = async () => {
  const sales = await prisma.sale.findMany({
    select: {
      id: true,
      total_amount: true,
      sale_date: true,
    },
    orderBy: {
      sale_date: "asc",
    },
  });

  const salesByDate = {};

  for (const sale of sales) {
    // sale_date is NOT NULL (defaults to now()).
    const date = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Africa/Kigali",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(sale.sale_date);

    if (!salesByDate[date]) {
      salesByDate[date] = { date, numberOfSales: 0, amounts: [] };
    }

    salesByDate[date].numberOfSales += 1;
    salesByDate[date].amounts.push(sale.total_amount);
  }

  return {
    totalSales: formatMoney(sumMoney(sales.map((sale) => sale.total_amount))),
    numberOfSales: sales.length,
    salesByDate: Object.values(salesByDate).map(
      ({ date, numberOfSales, amounts }) => ({
        date,
        numberOfSales,
        totalAmount: formatMoney(sumMoney(amounts)),
      }),
    ),
  };
};

// =========================
// EXPENSE SUMMARY
// =========================
const getExpenseSummary = async () => {
  const expenses = await prisma.expense.findMany({
    select: {
      id: true,
      title: true,
      category: true,
      amount: true,
      expenseDate: true,
    },
    orderBy: {
      expenseDate: "asc",
    },
  });

  const expensesByCategory = {};

  for (const expense of expenses) {
    const category = expense.category || "OTHER";

    if (!expensesByCategory[category]) {
      expensesByCategory[category] = {
        category,
        numberOfExpenses: 0,
        amounts: [],
      };
    }

    expensesByCategory[category].numberOfExpenses += 1;
    expensesByCategory[category].amounts.push(expense.amount);
  }

  return {
    totalExpenses: formatMoney(
      sumMoney(expenses.map((expense) => expense.amount)),
    ),
    numberOfExpenses: expenses.length,
    expensesByCategory: Object.values(expensesByCategory).map(
      ({ category, numberOfExpenses, amounts }) => ({
        category,
        numberOfExpenses,
        totalAmount: formatMoney(sumMoney(amounts)),
      }),
    ),
  };
};

// =========================
// REVENUE
// =========================
const getRevenue = async () => {
  const result = await prisma.sale.aggregate({
    _sum: {
      total_amount: true,
    },
  });

  return {
    revenue: formatMoney(moneyOrZero(result._sum.total_amount)),
  };
};

// =========================
// PROFIT
// =========================
const getProfit = async () => {
  const revenueResult = await prisma.sale.aggregate({
    _sum: {
      total_amount: true,
    },
  });

  const expenseResult = await prisma.expense.aggregate({
    _sum: {
      amount: true,
    },
  });

  const revenue = moneyOrZero(revenueResult._sum.total_amount);
  const totalExpenses = moneyOrZero(expenseResult._sum.amount);

  const { costOfGoodsSold, salesLinesWithoutCost } = await getCostOfGoodsSold();

  return {
    revenue: formatMoney(revenue),
    totalExpenses: formatMoney(totalExpenses),
    profit: formatMoney(revenue.minus(totalExpenses)),
    // What the goods sold cost, using the cost saved with each sale line
    // (not today's cost_price), so it does not change when prices change.
    costOfGoodsSold: formatMoney(costOfGoodsSold),
    grossProfit: formatMoney(revenue.minus(costOfGoodsSold)),
    // Lines with no saved cost (sold before costs were recorded, or a
    // product with no cost_price). They are left out of costOfGoodsSold.
    salesLinesWithoutCost,
  };
};

// Sum of quantity x unit_cost over all sale lines, in Decimal (exact).
const getCostOfGoodsSold = async () => {
  const lines = await prisma.saleItem.findMany({
    select: {
      quantity: true,
      unit_cost: true,
    },
  });

  const withCost = lines.filter(
    (line) => line.unit_cost !== null && line.unit_cost !== undefined,
  );

  return {
    costOfGoodsSold: sumMoney(
      withCost.map((line) => lineTotal(line.unit_cost, line.quantity)),
    ),
    salesLinesWithoutCost: lines.length - withCost.length,
  };
};

// =========================
// EXPORTS
// =========================
module.exports = {
  getSalesSummary,
  getExpenseSummary,
  getRevenue,
  getProfit,
};
