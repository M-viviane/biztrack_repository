const prisma = require("../config/prisma");
const { ConflictError, NotFoundError } = require("../utils/AppError");
const requireUserId = require("../utils/requireUserId");
const {
  assertMoneyInRange,
  lineTotal,
  sumMoney,
  toMoney,
  toMoneyOrNull,
} = require("../utils/money");
const { takeStockForLines } = require("./stockService");

// Merges lines for the same product into one line with the total quantity,
// keeping the order in which each product first appears.
// [{1,x2}, {2,x1}, {1,x3}] -> [{1,x5}, {2,x1}]
const mergeLines = (items) => {
  const quantities = new Map();
  for (const item of items) {
    const productId = Number(item.productId);
    quantities.set(productId, (quantities.get(productId) ?? 0) + Number(item.quantity));
  }
  return [...quantities].map(([productId, quantity]) => ({ productId, quantity }));
};

// =========================
// CREATE SALE
// =========================
// userId must be the logged-in user's id (req.user.id), never a value
// from the request body. items are already checked by Zod (at least one,
// each with a positive integer productId and quantity). Anything else the
// client sends (unit prices, totals, costs) is stripped by Zod and never
// used: prices, costs and the total come from the database only.
const createSale = async ({ userId, items }) => {
  const sellerId = requireUserId(userId, "record a sale");

  // The same product on two lines becomes one line (stock, price and cost
  // are then checked and saved once per product).
  const lines = mergeLines(items);

  const result = await prisma.$transaction(async (tx) => {
    // Load every product of the sale in ONE query.
    const products = await tx.product.findMany({
      where: { id: { in: lines.map((line) => line.productId) } },
    });
    const productById = new Map(products.map((product) => [product.id, product]));

    // One entry per product, priced once, so the sale total and its lines
    // always use the same price. Money is Decimal, never a JS float.
    const priced = [];

    // Check products and prices (stock is taken atomically below)
    for (const { productId, quantity } of lines) {
      const product = productById.get(productId);

      if (!product) {
        throw new NotFoundError(`Product ${productId} not found`);
      }

      if (!product.isActive) {
        throw new ConflictError(
          `Product ${productId} is inactive and cannot be sold`,
        );
      }

      if (product.selling_price === null) {
        throw new ConflictError(
          `Selling price is not set for product ${productId}`,
        );
      }

      const unitPrice = toMoney(product.selling_price);
      const subtotal = lineTotal(unitPrice, quantity);
      assertMoneyInRange(subtotal, `Line total for product ${productId}`);

      priced.push({
        productId,
        quantity,
        unitPrice,
        subtotal,
        // The cost NOW, kept with the sale: profit stays right after the
        // product's cost changes. null = the product has no cost set.
        unitCost: toMoneyOrNull(product.cost_price),
      });
    }

    const totalAmount = sumMoney(priced.map((line) => line.subtotal));
    assertMoneyInRange(totalAmount, "Sale total");

    // Take the stock atomically, before anything is written: one
    // UPDATE ... WHERE quantity >= n per product (src/services/stockService.js).
    // If any product does not have enough left (even because another
    // cashier just sold it), or has no inventory row, this throws a 409 and
    // the whole sale is undone.
    await takeStockForLines(tx, lines);

    // Create sale
    const sale = await tx.sale.create({
      data: {
        user_id: sellerId,
        total_amount: totalAmount,
        // sale_date and created_at default to now() in the database.
      },
    });

    // Create sale items and stock movements (the stock was taken above)
    for (const { productId, quantity, unitPrice, subtotal, unitCost } of priced) {
      // Create sale item
      await tx.saleItem.create({
        data: {
          sale_id: sale.id,
          product_id: productId,
          quantity,
          unit_price: unitPrice,
          total_price: subtotal,
          unit_cost: unitCost,
        },
      });

      // Record stock OUT movement
      await tx.inventoryMovement.create({
        data: {
          productId,
          quantity,
          type: "OUT",
          reference: `SALE-${sale.id}`,
          userId: sellerId,
        },
      });
    }

    return sale;
  });

  return result;
};

// =========================
// GET ALL SALES
// =========================
const getSales = async () => {
  return await prisma.sale.findMany({
    include: {
      sale_items: {
        include: {
          product: true,
        },
      },
    },
    orderBy: {
      id: "desc",
    },
  });
};

// =========================
// GET SALE BY ID
// =========================
const getSaleById = async (id) => {
  const sale = await prisma.sale.findUnique({
    where: {
      id: Number(id),
    },
    include: {
      sale_items: {
        include: {
          product: true,
        },
      },
    },
  });

  if (!sale) {
    throw new NotFoundError("Sale not found");
  }

  return sale;
};

// =========================
// EXPORT
// =========================
module.exports = {
  createSale,
  getSales,
  getSaleById,
};
