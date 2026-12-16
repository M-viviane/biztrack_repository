const prisma = require("../config/prisma");
const { formatMoney } = require("../utils/money");
const { COMPLETED_SALES, getProfitTotals } = require("./salesTotals");

// Money totals are Decimal (never JS floats), returned as "1500.00".
// They come from salesTotals.js, so they always match the profit report.

const getDashboard = async () => {
  // Total products (retired products are not counted)
  const totalProducts = await prisma.product.count({
    where: {
      isActive: true,
    },
  });

  // Total sales (voided sales are kept but not counted)
  const totalSales = await prisma.sale.count({
    where: COMPLETED_SALES,
  });

  // Revenue (completed sales minus returns), expenses, cost of goods sold,
  // gross profit and profit (= gross profit - expenses).
  const totals = await getProfitTotals();

  // Get inventory records of active products only, so retired products
  // do not add to stock totals or trigger low-stock alerts
  const inventory = await prisma.inventory.findMany({
    where: {
      product: {
        isActive: true,
      },
    },
    select: {
      quantity: true,
    },
  });

  // Total stock
  const totalStock = inventory.reduce(
    (total, item) => total + item.quantity,
    0,
  );

  // Low stock
  const lowStockProducts = inventory.filter(
    (item) => item.quantity <= 5,
  ).length;

  const highStockProducts = inventory.filter(
    (item) => item.quantity > 5,
  ).length;

  return {
    totalProducts,
    totalSales,
    totalRevenue: formatMoney(totals.revenue),
    totalExpenses: formatMoney(totals.totalExpenses),
    costOfGoodsSold: formatMoney(totals.costOfGoodsSold),
    grossProfit: formatMoney(totals.grossProfit),
    profit: formatMoney(totals.profit),
    totalStock,
    lowStockProducts,
    highStockProducts,
  };
};

module.exports = {
  getDashboard,
};
