// One definition of the money totals for the reports and the dashboard, so
// they always agree:
//
//   grossSales      = sum of COMPLETED sales
//   returns         = refunds of returns on those sales
//   revenue         = grossSales - returns
//   costOfGoodsSold = unit_cost x (quantity - returned_quantity) over the
//                     lines of COMPLETED sales (the cost saved at checkout)
//   grossProfit     = revenue - costOfGoodsSold
//   profit          = grossProfit - expenses
//
// Voided sales are kept in the database (nothing disappears) but count for
// nothing, and neither do returns on them (the void already reversed the
// stock that was still out).
//
// All money is Decimal (never JS floats); callers format it for the API.

const prisma = require("../config/prisma");
const { lineTotal, sumMoney, toMoney } = require("../utils/money");

const COMPLETED_SALES = { status: "COMPLETED" };
const RETURNS_ON_COMPLETED_SALES = { sales: COMPLETED_SALES };

// Prisma's _sum is null when there are no rows.
const moneyOrZero = (value) => toMoney(value ?? 0);

const getNetRevenue = async () => {
  const salesResult = await prisma.sale.aggregate({
    where: COMPLETED_SALES,
    _sum: {
      total_amount: true,
    },
  });

  const returnsResult = await prisma.saleReturn.aggregate({
    where: RETURNS_ON_COMPLETED_SALES,
    _sum: {
      total_amount: true,
    },
  });

  const grossSales = moneyOrZero(salesResult._sum.total_amount);
  const returns = moneyOrZero(returnsResult._sum.total_amount);

  return {
    grossSales,
    returns,
    revenue: grossSales.minus(returns),
  };
};

// What the goods that stayed sold cost. Returned units came back into
// stock, so they are not a cost; voided sales are left out entirely.
const getCostOfGoodsSold = async () => {
  const lines = await prisma.saleItem.findMany({
    where: {
      sales: COMPLETED_SALES,
    },
    select: {
      quantity: true,
      returned_quantity: true,
      unit_cost: true,
    },
  });

  // Units still sold on each line (all of them came back = no cost at all).
  const kept = lines
    .map((line) => ({
      unitCost: line.unit_cost,
      quantity: line.quantity - (line.returned_quantity ?? 0),
    }))
    .filter((line) => line.quantity > 0);

  const withCost = kept.filter(
    (line) => line.unitCost !== null && line.unitCost !== undefined,
  );

  return {
    costOfGoodsSold: sumMoney(
      withCost.map((line) => lineTotal(line.unitCost, line.quantity)),
    ),
    // Lines with no saved cost (sold before costs were recorded, or a
    // product with no cost_price). They are left out of costOfGoodsSold.
    salesLinesWithoutCost: kept.length - withCost.length,
  };
};

const getTotalExpenses = async () => {
  const result = await prisma.expense.aggregate({
    _sum: {
      amount: true,
    },
  });

  return moneyOrZero(result._sum.amount);
};

// Everything the profit report and the dashboard show, as Decimals.
const getProfitTotals = async () => {
  const { grossSales, returns, revenue } = await getNetRevenue();
  const totalExpenses = await getTotalExpenses();
  const { costOfGoodsSold, salesLinesWithoutCost } = await getCostOfGoodsSold();
  const grossProfit = revenue.minus(costOfGoodsSold);

  return {
    grossSales,
    returns,
    revenue,
    totalExpenses,
    costOfGoodsSold,
    grossProfit,
    profit: grossProfit.minus(totalExpenses),
    salesLinesWithoutCost,
  };
};

module.exports = {
  COMPLETED_SALES,
  RETURNS_ON_COMPLETED_SALES,
  getNetRevenue,
  getCostOfGoodsSold,
  getTotalExpenses,
  getProfitTotals,
};
