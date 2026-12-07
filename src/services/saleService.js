const prisma = require("../config/prisma");
const { ConflictError, NotFoundError } = require("../utils/AppError");
const requireUserId = require("../utils/requireUserId");
const {
  assertMoneyInRange,
  lineTotal,
  sumMoney,
  toMoney,
} = require("../utils/money");

// =========================
// CREATE SALE
// =========================
// userId must be the logged-in user's id (req.user.id), never a value
// from the request body. items are already checked by Zod (at least one,
// each with a positive integer productId and quantity).
const createSale = async ({ userId, items }) => {
  const sellerId = requireUserId(userId, "record a sale");

  const result = await prisma.$transaction(async (tx) => {
    // One entry per item, priced once, so the sale total and its lines
    // always use the same price. Money is Decimal, never a JS float.
    const lines = [];

    // Check products, prices and stock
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
          `Product ${productId} is inactive and cannot be sold`,
        );
      }

      if (product.selling_price === null) {
        throw new ConflictError(
          `Selling price is not set for product ${productId}`,
        );
      }

      const inventory = await tx.inventory.findUnique({
        where: {
          productId,
        },
      });

      if (!inventory) {
        throw new ConflictError(`Inventory not found for product ${productId}`);
      }

      if (inventory.quantity < quantity) {
        throw new ConflictError(
          `Insufficient stock for product ${productId}. Available quantity: ${inventory.quantity}`,
        );
      }

      const unitPrice = toMoney(product.selling_price);
      const subtotal = lineTotal(unitPrice, quantity);
      assertMoneyInRange(subtotal, `Line total for product ${productId}`);

      lines.push({ productId, quantity, unitPrice, subtotal });
    }

    const totalAmount = sumMoney(lines.map((line) => line.subtotal));
    assertMoneyInRange(totalAmount, "Sale total");

    // Create sale
    const sale = await tx.sale.create({
      data: {
        user_id: sellerId,
        total_amount: totalAmount,
        // sale_date and created_at default to now() in the database.
      },
    });

    // Create sale items and decrease stock
    for (const { productId, quantity, unitPrice, subtotal } of lines) {
      // Create sale item
      await tx.saleItem.create({
        data: {
          sale_id: sale.id,
          product_id: productId,
          quantity,
          unit_price: unitPrice,
          total_price: subtotal,
        },
      });

      // Decrease inventory (updatedAt is set by Prisma: @updatedAt).
      // If a parallel sale took the stock since the check above, the
      // database refuses to go below 0 (CHECK) and the whole sale is
      // undone; errorHandler answers 409.
      await tx.inventory.update({
        where: {
          productId,
        },
        data: {
          quantity: {
            decrement: quantity,
          },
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
