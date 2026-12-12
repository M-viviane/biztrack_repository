// Row locks for voids, returns and audited updates.
//
// Voiding and returning both read a record, check it, then change it and
// the stock. Two requests doing this at the same time on the same sale (two
// voids, or a void and a return) could both pass the checks and reverse the
// stock twice. Locking the sale or purchase row first (SELECT ... FOR UPDATE,
// held until the transaction ends) makes the second request wait and then
// see the first one's result.
//
// Must be called with the transaction client (tx), never the global prisma.
// Table names are the mapped ones ("sales", "purchases"), not model names.

const { NotFoundError } = require("../utils/AppError");

const lockSale = async (tx, saleId) => {
  const rows = await tx.$queryRaw`SELECT id FROM "sales" WHERE id = ${saleId} FOR UPDATE`;

  if (rows.length === 0) {
    throw new NotFoundError("Sale not found");
  }
};

const lockPurchase = async (tx, purchaseId) => {
  const rows = await tx.$queryRaw`SELECT id FROM "purchases" WHERE id = ${purchaseId} FOR UPDATE`;

  if (rows.length === 0) {
    throw new NotFoundError("Purchase not found");
  }
};

// The audit log stores a record's state BEFORE a change. Locking the row
// first means nobody else can change it between that read and the write,
// so the "before" in the log is exactly what was replaced.

// Returns false (instead of throwing) when there is no such product: the
// product service answers 404 itself.
const lockProduct = async (tx, productId) => {
  const rows = await tx.$queryRaw`SELECT id FROM "product" WHERE id = ${productId} FOR UPDATE`;
  return rows.length > 0;
};

const lockExpense = async (tx, expenseId) => {
  const rows = await tx.$queryRaw`SELECT id FROM "expenses" WHERE id = ${expenseId} FOR UPDATE`;

  if (rows.length === 0) {
    throw new NotFoundError("Expense not found");
  }
};

const lockUser = async (tx, userId) => {
  const rows = await tx.$queryRaw`SELECT id FROM "users" WHERE id = ${userId} FOR UPDATE`;

  if (rows.length === 0) {
    throw new NotFoundError("User not found");
  }
};

module.exports = {
  lockSale,
  lockPurchase,
  lockProduct,
  lockExpense,
  lockUser,
};
