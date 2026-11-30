const prisma = require("../config/prisma");
const {
  ConflictError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} = require("../utils/AppError");

// =========================
// CREATE SALE
// =========================
// userId must be the logged-in user's id (req.user.id), never a value
// from the request body.
const createSale = async ({ userId, items }) => {
  const sellerId = Number(userId);

  if (!Number.isInteger(sellerId) || sellerId <= 0) {
    throw new UnauthorizedError("A logged-in user is required to record a sale");
  }

  if (!items || !Array.isArray(items) || items.length === 0) {
    throw new ValidationError("Sale must contain at least one item");
  }

  const result = await prisma.$transaction(async (tx) => {
    let totalAmount = 0;

    // Check products, prices and stock
    for (const item of items) {
      const productId = Number(item.productId);
      const quantity = Number(item.quantity);

      if (!productId || !quantity) {
        throw new ValidationError("productId and quantity are required");
      }

      if (quantity <= 0) {
        throw new ValidationError("Quantity must be greater than 0");
      }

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

      const inventory = await tx.inventory.findUnique({
        where: {
          productId,
        },
      });

      if (!inventory) {
        throw new ConflictError(
          `Inventory not found for product ${productId}`
        );
      }

      if (inventory.quantity < quantity) {
        throw new ConflictError(
          `Insufficient stock for product ${productId}. Available quantity: ${inventory.quantity}`
        );
      }

      const sellingPrice = Number(product.selling_price);

      totalAmount += quantity * sellingPrice;
    }

    // Create sale
    const sale = await tx.sales.create({
      data: {
        user_id: sellerId,
        total_amount: totalAmount,
        sale_date: new Date(),
        created_at: new Date(),
      },
    });

    // Create sale items and decrease stock
    for (const item of items) {
      const productId = Number(item.productId);
      const quantity = Number(item.quantity);

      const product = await tx.product.findUnique({
        where: {
          id: productId,
        },
      });

      const sellingPrice = Number(product.selling_price);
      const subtotal = quantity * sellingPrice;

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

      // Decrease inventory
      await tx.inventory.update({
        where: {
          productId,
        },
        data: {
          quantity: {
            decrement: quantity,
          },
          updatedAt: new Date(),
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