// One definition of "revenue" for the reports and the dashboard, so they
// always agree:
//
//   revenue = sum of COMPLETED sales - refunds of returns on those sales
//
// Voided sales are kept in the database (nothing disappears) but count for
// nothing, and neither do returns on them (their stock was already
// reversed by the void).

const prisma = require("../config/prisma");

const COMPLETED_SALES = { status: "COMPLETED" };
const RETURNS_ON_COMPLETED_SALES = { sales: COMPLETED_SALES };

const getNetRevenue = async () => {
  const salesResult = await prisma.sales.aggregate({
    where: COMPLETED_SALES,
    _sum: {
      total_amount: true,
    },
  });

  const returnsResult = await prisma.sale_returns.aggregate({
    where: RETURNS_ON_COMPLETED_SALES,
    _sum: {
      total_amount: true,
    },
  });

  const grossSales = Number(salesResult._sum.total_amount || 0);
  const returns = Number(returnsResult._sum.total_amount || 0);

  return {
    grossSales,
    returns,
    revenue: grossSales - returns,
  };
};

module.exports = {
  COMPLETED_SALES,
  RETURNS_ON_COMPLETED_SALES,
  getNetRevenue,
};
