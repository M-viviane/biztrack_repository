const prisma = require("../config/prisma");
const {
  ConflictError,
  NotFoundError,
  UnauthorizedError,
} = require("../utils/AppError");
const { takeStockForLines } = require("./stockService");

// =========================
// CREATE SALE
// =========================
// userId must be the logged-in user's id (req.user.id), never a value
// from the request body. items are already checked by Zod (at least one,
// each with a positive integer productId and quantity).
const createSale = async ({ userId, items }) => {
  const sellerId = Number(userId);

  if (!Number.isInteger(sellerId) || sellerId <= 0) {
    throw new UnauthorizedError("A logged-in user is required to record a sale");
  }

  const result = await prisma.$transaction(async (tx) => {
    let totalAmount = 0;
    // One entry per item, priced once, so the total and the lines match.
    const lines = [];

    // Check products and prices
    for (const item of items) {
      const productId = Number(item.productId);
      const quantity = Number(item.quantity);

      const product = await tx.product.findUnique({
        where: {
          id: productId,
        },
      });

      if (!product) {
        throw new NotFoundError(`Product ${productId} not found`);
      }

      if (!product.isActive) {
        throw new ConflictError(
          `Product ${productId} is inactive and cannot be sold`
        );
      }

      if (product.selling_price === null) {
        throw new ConflictError(
          `Selling price is not set for product ${productId}`
        );
      }

      const sellingPrice = Number(product.selling_price);
      const subtotal = quantity * sellingPrice;

      totalAmount += subtotal;
      lines.push({ productId, quantity, sellingPrice, subtotal });
    }

    // Take the stock atomically, before anything is written. If any
    // product does not have enough left (even because another cashier
    // just sold it), this throws a 409 and the whole sale is undone.
    await takeStockForLines(tx, lines);

    // Create sale
    const sale = await tx.sales.create({
      data: {
        user_id: sellerId,
        total_amount: totalAmount,
        sale_date: new Date(),
        created_at: new Date(),
      },
    });

    // Create sale items and stock movements
    for (const { productId, quantity, sellingPrice, subtotal } of lines) {
      // Create sale item
      await tx.sale_items.create({
        data: {
          sale_id: sale.id,
          product_id: productId,
          quantity,
          unit_price: sellingPrice,
          total_price: subtotal,
        },
      });

      // Record stock OUT movement
      await tx.inventoryMovement.create({
        data: {
          productId,
          quantity,
          type: "OUT",
          reference: `SALE-${sale.id}`,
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
  return await prisma.sales.findMany({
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
  const sale = await prisma.sales.findUnique({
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