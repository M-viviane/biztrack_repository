
const prisma = require("../config/prisma");
const {
  COMPLETED_SALES,
  RETURNS_ON_COMPLETED_SALES,
  getNetRevenue,
} = require("./salesTotals");

// Calendar day in the business's time zone (YYYY-MM-DD).
const DAY_FORMAT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Africa/Kigali",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const dayOf = (date) => (date ? DAY_FORMAT.format(date) : "Unknown date");

// =========================
// SALES SUMMARY
// =========================
// Only COMPLETED sales count; voided ones are left out. Returns are shown
// on the day they happened (not the day of the original sale) and
// subtracted: netAmount = totalAmount - returnedAmount.
const getSalesSummary = async () => {
  const sales = await prisma.sales.findMany({
    where: COMPLETED_SALES,
    select: {
      id: true,
      total_amount: true,
      sale_date: true,
    },
    orderBy: {
      sale_date: "asc",
    },
  });

  const saleReturns = await prisma.sale_returns.findMany({
    where: RETURNS_ON_COMPLETED_SALES,
    select: {
      id: true,
      total_amount: true,
      created_at: true,
    },
    orderBy: {
      created_at: "asc",
    },
  });

  let totalSales = 0;
  let totalReturns = 0;
  const salesByDate = {};

  const dayEntry = (date) => {
    if (!salesByDate[date]) {
      salesByDate[date] = {
        date,
        numberOfSales: 0,
        totalAmount: 0,
        numberOfReturns: 0,
        returnedAmount: 0,
        netAmount: 0,
      };
    }

    return salesByDate[date];
  };

  for (const sale of sales) {
    const amount = Number(sale.total_amount || 0);
    const entry = dayEntry(dayOf(sale.sale_date));

    totalSales += amount;
    entry.numberOfSales += 1;
    entry.totalAmount += amount;
    entry.netAmount += amount;
  }

  for (const saleReturn of saleReturns) {
    const amount = Number(saleReturn.total_amount || 0);
    const entry = dayEntry(dayOf(saleReturn.created_at));

    totalReturns += amount;
    entry.numberOfReturns += 1;
    entry.returnedAmount += amount;
    entry.netAmount -= amount;
  }

  return {
    totalSales,
    totalReturns,
    netSales: totalSales - totalReturns,
    numberOfSales: sales.length,
    numberOfReturns: saleReturns.length,
    salesByDate: Object.values(salesByDate).sort((a, b) =>
      a.date.localeCompare(b.date)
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

  let totalExpenses = 0;
  const expensesByCategory = {};

  for (const expense of expenses) {
    const amount = Number(expense.amount || 0);

    totalExpenses += amount;

    const category = expense.category || "OTHER";

    if (!expensesByCategory[category]) {
      expensesByCategory[category] = {
        category,
        numberOfExpenses: 0,
        totalAmount: 0,
      };
    }

    expensesByCategory[category].numberOfExpenses += 1;
    expensesByCategory[category].totalAmount += amount;
  }

  return {
    totalExpenses,
    numberOfExpenses: expenses.length,
    expensesByCategory: Object.values(expensesByCategory),
  };
};

// =========================
// REVENUE
// =========================
// revenue = COMPLETED sales - their returns (see salesTotals.js).
const getRevenue = async () => {
  return await getNetRevenue();
};

// =========================
// PROFIT
// =========================
const getProfit = async () => {
  const { grossSales, returns, revenue } = await getNetRevenue();

  const expenseResult = await prisma.expense.aggregate({
    _sum: {
      amount: true,
    },
  });

  const totalExpenses = Number(expenseResult._sum.amount || 0);

  const profit = revenue - totalExpenses;

  return {
    revenue,
    grossSales,
    returns,
    totalExpenses,
    profit,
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

