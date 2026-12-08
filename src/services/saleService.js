const prisma = require("../config/prisma");
const {
  ConflictError,
  NotFoundError,
  UnauthorizedError,
} = require("../utils/AppError");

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
  const sellerId = Number(userId);

  if (!Number.isInteger(sellerId) || sellerId <= 0) {
    throw new UnauthorizedError("A logged-in user is required to record a sale");
  }

  // The same product on two lines becomes one line (stock, price and cost
  // are then checked and saved once per product).
  const lines = mergeLines(items);

  const result = await prisma.$transaction(async (tx) => {
    // Load every product of the sale in ONE query.
    const products = await tx.product.findMany({
      where: { id: { in: lines.map((line) => line.productId) } },
    });
    const productById = new Map(products.map((product) => [product.id, product]));

    let totalAmount = 0;
    const priced = [];

    // Check products, prices and stock
    for (const { productId, quantity } of lines) {
      const product = productById.get(productId);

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

      const unitPrice = Number(product.selling_price);
      const subtotal = quantity * unitPrice;

      totalAmount += subtotal;
      priced.push({
        productId,
        quantity,
        unitPrice,
        subtotal,
        // The cost NOW, kept with the sale: profit stays right after the
        // product's cost changes. null = the product has no cost set.
        unitCost: product.cost_price,
      });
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
    for (const { productId, quantity, unitPrice, subtotal, unitCost } of priced) {
      // Create sale item
      await tx.sale_items.create({
        data: {
          sale_id: sale.id,
          product_id: productId,
          quantity,
          unit_price: unitPrice,
          total_price: subtotal,
          unit_cost: unitCost,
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
