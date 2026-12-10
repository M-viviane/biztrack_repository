const { ConflictError } = require("../utils/AppError");

// The ONE way stock leaves the inventory (sales and stock-out both use it).
//
// It never reads the stock and then writes it: two cashiers checking out at
// the same moment would both read "1 left" and both sell it. Instead it is
// one atomic statement, which only changes the row if there is enough:
//
//   UPDATE inventory SET quantity = quantity - $qty
//    WHERE product_id = $id AND quantity >= $qty
//
// Postgres locks the row while it runs, so the second checkout waits, then
// sees the new quantity. If there is not enough left, no row changes
// (count = 0) and this throws a 409, which undoes the caller's transaction.
//
// The database CHECK (quantity >= 0) is the final guard: even code that
// bypasses this helper cannot store negative stock (inventory_quantity_check
// from the consistent_schema migration; errorHandler answers 409).
//
// updatedAt is not set here: it is @updatedAt, so Prisma sets it.
//
// db: the Prisma client, or the `tx` of a transaction.
const takeStock = async (db, { productId, quantity }) => {
  const { count } = await db.inventory.updateMany({
    where: { productId, quantity: { gte: quantity } },
    data: { quantity: { decrement: quantity } },
  });

  if (count === 1) {
    return;
  }

  // Nothing changed: say why.
  const inventory = await db.inventory.findUnique({ where: { productId } });

  if (!inventory) {
    throw new ConflictError(`Inventory not found for product ${productId}`, {
      productId,
      required: quantity,
      available: 0,
    });
  }

  throw new ConflictError(
    `Insufficient stock for product ${productId}. Available quantity: ${inventory.quantity}`,
    { productId, required: quantity, available: inventory.quantity },
  );
};

// Takes stock for several lines at once, e.g. a sale.
// - The same product on two lines is taken once, for the total, so the
//   check covers the whole sale.
// - Products are taken in id order. Two sales of [A, B] and [B, A] would
//   otherwise lock A and B in opposite orders and deadlock each other.
const takeStockForLines = async (db, lines) => {
  const totals = new Map();
  for (const { productId, quantity } of lines) {
    totals.set(productId, (totals.get(productId) ?? 0) + quantity);
  }

  const productIds = [...totals.keys()].sort((a, b) => a - b);
  for (const productId of productIds) {
    await takeStock(db, { productId, quantity: totals.get(productId) });
  }
};

module.exports = {
  takeStock,
  takeStockForLines,
};
