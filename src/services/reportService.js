const prisma = require("../config/prisma");
const { formatMoney, sumMoney } = require("../utils/money");
const {
  COMPLETED_SALES,
  RETURNS_ON_COMPLETED_SALES,
  getNetRevenue,
  getProfitTotals,
} = require("./salesTotals");

// Money is added with Decimal (never JS floats) and returned as a string
// with exactly 2 decimals, e.g. "1500.00". See docs/adr/0001-money-as-decimal.md.
// Voided sales are left out of every total; returns are subtracted
// (src/services/salesTotals.js has the one definition of each total).

// Calendar day in the business's time zone (YYYY-MM-DD).
const DAY_FORMAT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Africa/Kigali",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

// =========================
// SALES SUMMARY
// =========================
// Only COMPLETED sales count. Returns are shown on the day they happened
// (not the day of the original sale) and subtracted:
// netAmount = totalAmount - returnedAmount.
const getSalesSummary = async () => {
  const sales = await prisma.sale.findMany({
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

  const saleReturns = await prisma.saleReturn.findMany({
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

  const salesByDate = {};

  const dayEntry = (date) => {
    if (!salesByDate[date]) {
      salesByDate[date] = {
        date,
        numberOfSales: 0,
        amounts: [],
        numberOfReturns: 0,
        returnedAmounts: [],
      };
    }
    return salesByDate[date];
  };

  for (const sale of sales) {
    // sale_date is NOT NULL (defaults to now()).
    const entry = dayEntry(DAY_FORMAT.format(sale.sale_date));
    entry.numberOfSales += 1;
    entry.amounts.push(sale.total_amount);
  }

  for (const saleReturn of saleReturns) {
    const entry = dayEntry(DAY_FORMAT.format(saleReturn.created_at));
    entry.numberOfReturns += 1;
    entry.returnedAmounts.push(saleReturn.total_amount);
  }

  const totalSales = sumMoney(sales.map((sale) => sale.total_amount));
  const totalReturns = sumMoney(saleReturns.map((r) => r.total_amount));

  return {
    totalSales: formatMoney(totalSales),
    totalReturns: formatMoney(totalReturns),
    netSales: formatMoney(totalSales.minus(totalReturns)),
    numberOfSales: sales.length,
    numberOfReturns: saleReturns.length,
    salesByDate: Object.values(salesByDate)
      .sort((a, b) => a.date.localeCompare(b.date))
      .map(({ date, numberOfSales, amounts, numberOfReturns, returnedAmounts }) => {
        const totalAmount = sumMoney(amounts);
        const returnedAmount = sumMoney(returnedAmounts);
        return {
          date,
          numberOfSales,
          totalAmount: formatMoney(totalAmount),
          numberOfReturns,
          returnedAmount: formatMoney(returnedAmount),
          netAmount: formatMoney(totalAmount.minus(returnedAmount)),
        };
      }),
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
// revenue = COMPLETED sales - their returns.
const getRevenue = async () => {
  const { revenue, grossSales, returns } = await getNetRevenue();

  return {
    revenue: formatMoney(revenue),
    grossSales: formatMoney(grossSales),
    returns: formatMoney(returns),
  };
};

// =========================
// PROFIT
// =========================
// profit = revenue - costOfGoodsSold - totalExpenses (salesTotals.js).
const getProfit = async () => {
  const totals = await getProfitTotals();

  return {
    revenue: formatMoney(totals.revenue),
    grossSales: formatMoney(totals.grossSales),
    returns: formatMoney(totals.returns),
    totalExpenses: formatMoney(totals.totalExpenses),
    profit: formatMoney(totals.profit),
    // What the goods that stayed sold cost, using the cost saved with each
    // sale line (not today's cost_price), so it does not change when prices
    // change. Returned units and voided sales are not a cost.
    costOfGoodsSold: formatMoney(totals.costOfGoodsSold),
    grossProfit: formatMoney(totals.grossProfit),
    // Lines with no saved cost (sold before costs were recorded, or a
    // product with no cost_price). They are left out of costOfGoodsSold.
    salesLinesWithoutCost: totals.salesLinesWithoutCost,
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
