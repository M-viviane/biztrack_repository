const prisma = require("../config/prisma");
const {
  ConflictError,
  NotFoundError,
  UnauthorizedError,
} = require("../utils/AppError");
const requireUserId = require("../utils/requireUserId");
const {
  assertMoneyInRange,
  lineTotal,
  sumMoney,
  toMoney,
} = require("../utils/money");

// ======================================
// CREATE PURCHASE
// ======================================
// Input is already checked by Zod (src/validators/purchasevalidator.js):
// ids and quantities are positive integers, unitCost is a money string
// >= 0 with at most 2 decimals, items not empty.
// userId must be the logged-in user's id (req.user.id), never a value
// from the request body.
const createPurchase = async ({ supplierId, userId, items }) => {
  const buyerId = requireUserId(userId, "record a purchase");

  return await prisma.$transaction(async (tx) => {
    // Money is Decimal, never a JS float (unitCost arrives as "12.50").
    const lines = [];

    // Validate products and calculate total purchase amount
    for (const item of items) {
      const productId = Number(item.productId);
      const quantity = Number(item.quantity);
      const unitCost = toMoney(item.unitCost);

      const product = await tx.product.findUnique({
        where: { id: productId },
      });

      if (!product) {
        throw new NotFoundError(`Product ${productId} not found`);
      }

      if (!product.isActive) {
        throw new ConflictError(
          `Product ${productId} is inactive and cannot be purchased`,
        );
      }

      const subtotal = lineTotal(unitCost, quantity);
      assertMoneyInRange(subtotal, `Line total for product ${productId}`);

      lines.push({ productId, quantity, unitCost, subtotal });
    }

    const totalAmount = sumMoney(lines.map((line) => line.subtotal));
    assertMoneyInRange(totalAmount, "Purchase total");

    // Verify that the supplier exists
    const supplier = await tx.supplier.findUnique({
      where: { id: Number(supplierId) },
    });

    if (!supplier) {
      throw new NotFoundError("Supplier not found");
    }

    // The logged-in user must still exist (e.g. not removed after login).
    const user = await tx.user.findUnique({
      where: { id: buyerId },
    });

    if (!user) {
      throw new UnauthorizedError("Your account no longer exists");
    }

    // Create the purchase and include supplier and user information
    const purchase = await tx.purchase.create({
      data: {
        supplier_id: Number(supplierId),
        user_id: buyerId,
        total_amount: totalAmount,
        // purchase_date and created_at default to now() in the database.
      },
      include: {
        suppliers: true,
        users: {
          select: {
            id: true,
            name: true,
            email: true,
            role_id: true,
            roles: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
      },
    });

    // Create purchase items, increase stock, and record movements
    for (const { productId, quantity, unitCost, subtotal } of lines) {
      await tx.purchaseItem.create({
        data: {
          purchase_id: purchase.id,
          product_id: productId,
          quantity,
          unit_cost: unitCost,
          total_cost: subtotal,
        },
      });

      // Increase inventory
      await tx.inventory.upsert({
        where: { productId },
        update: {
          quantity: {
            increment: quantity,
          },
        },
        create: {
          productId,
          quantity,
        },
      });

      // Record stock movement
      await tx.inventoryMovement.create({
        data: {
          productId,
          quantity,
          type: "IN",
          reference: `PURCHASE-${purchase.id}`,
          userId: buyerId,
        },
      });
    }

    // Return purchase with supplier and user information
    return purchase;
  });
};

// ======================================
// GET ALL PURCHASES
// ======================================
const getPurchases = async () => {
  return await prisma.purchase.findMany({
    include: {
      suppliers: true,
      users: {
        select: {
          id: true,
          name: true,
          email: true,
          role_id: true,
          roles: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      },
      purchase_items: {
        include: {
          product: true,
        },
      },
    },
    orderBy: {
      id: "asc",
    },
  });
};

// ======================================
// GET PURCHASE BY ID
// ======================================
const getPurchaseById = async (id) => {
  const purchaseId = Number(id);

  const purchase = await prisma.purchase.findUnique({
    where: {
      id: purchaseId,
    },
    include: {
      suppliers: true,
      users: {
        select: {
          id: true,
          name: true,
          email: true,
          role_id: true,
          roles: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      },
      purchase_items: {
        include: {
          product: true,
        },
      },
    },
  });

  if (!purchase) {
    throw new NotFoundError("Purchase not found");
  }

  return purchase;
};

// ======================================
// UPDATE PURCHASE
// ======================================
// Only the supplier can be changed. The user who recorded the purchase
// never changes, so the record stays attributed to whoever made it.
const updatePurchase = async (id, data) => {
  const purchaseId = Number(id);

  const purchase = await prisma.purchase.findUnique({
    where: { id: purchaseId },
  });

  if (!purchase) {
    throw new NotFoundError("Purchase not found");
  }

  // Verify the supplier exists
  const supplier = await prisma.supplier.findUnique({
    where: { id: Number(data.supplierId) },
  });

  if (!supplier) {
    throw new NotFoundError("Supplier not found");
  }

  return await prisma.purchase.update({
    where: { id: purchaseId },
    data: {
      supplier_id: Number(data.supplierId),
    },
    include: {
      suppliers: true,
      users: {
        select: {
          id: true,
          name: true,
          email: true,
          role_id: true,
          roles: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      },
    },
  });
};

// ======================================
// DELETE PURCHASE
// ======================================
const deletePurchase = async (id) => {
  const purchaseId = Number(id);

  const purchase = await prisma.purchase.findUnique({
    where: { id: purchaseId },
  });

  if (!purchase) {
    throw new NotFoundError("Purchase not found");
  }

  return await prisma.$transaction(async (tx) => {
    // Delete related purchase items first
    await tx.purchaseItem.deleteMany({
      where: { purchase_id: purchaseId },
    });

    // Delete the purchase record
    return await tx.purchase.delete({
      where: { id: purchaseId },
    });
  });
};

// ======================================
// EXPORT FUNCTIONS
// ======================================
module.exports = {
  createPurchase,
  getPurchases,
  getPurchaseById,
  updatePurchase,
  deletePurchase,
};
