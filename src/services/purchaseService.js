
const prisma = require("../config/prisma");
const {
  ConflictError,
  NotFoundError,
  UnauthorizedError,
} = require("../utils/AppError");
const { lockPurchase } = require("./recordLocks");

// What a purchase looks like after a void: supplier, recording user, lines
// and who voided it (users without password hashes).
const PURCHASE_INCLUDE = {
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
  voidedBy: {
    select: {
      id: true,
      name: true,
    },
  },
};

// ======================================
// CREATE PURCHASE
// ======================================
// Input is already checked by Zod (src/validators/purchasevalidator.js):
// ids and quantities are positive integers, unitCost >= 0, items not empty.
const createPurchase = async ({ supplierId, userId, items }) => {
  return await prisma.$transaction(async (tx) => {
    let totalAmount = 0;

    // Validate products and calculate total purchase amount
    for (const item of items) {
      const productId = Number(item.productId);
      const quantity = Number(item.quantity);
      const unitCost = Number(item.unitCost);

      const product = await tx.product.findUnique({
        where: { id: productId },
      });

      if (!product) {
        throw new NotFoundError(`Product ${productId} not found`);
      }

      if (!product.isActive) {
        throw new ConflictError(
          `Product ${productId} is inactive and cannot be purchased`
        );
      }

      totalAmount += quantity * unitCost;
    }

    // Verify that the supplier exists
    const supplier = await tx.suppliers.findUnique({
      where: { id: Number(supplierId) },
    });

    if (!supplier) {
      throw new NotFoundError("Supplier not found");
    }

    // Verify that the user exists
    const user = await tx.users.findUnique({
      where: { id: Number(userId) },
    });

    if (!user) {
      throw new NotFoundError("User not found");
    }

    // Create the purchase and include supplier and user information
    const purchase = await tx.purchases.create({
      data: {
        supplier_id: Number(supplierId),
        user_id: Number(userId),
        total_amount: totalAmount,
        purchase_datee: new Date(),
        created_at: new Date(),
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
    for (const item of items) {
      const productId = Number(item.productId);
      const quantity = Number(item.quantity);
      const unitCost = Number(item.unitCost);

      await tx.purchase_items.create({
        data: {
          purchase_id: purchase.id,
          product_id: productId,
          quantity,
          unit_cost: unitCost,
          total_cost: quantity * unitCost,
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
// Voided purchases are listed too (with status VOIDED): nothing disappears.
const getPurchases = async () => {
  return await prisma.purchases.findMany({
    include: PURCHASE_INCLUDE,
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

  const purchase = await prisma.purchases.findUnique({
    where: {
      id: purchaseId,
    },
    include: PURCHASE_INCLUDE,
  });

  if (!purchase) {
    throw new NotFoundError("Purchase not found");
  }

  return purchase;
};

// ======================================
// UPDATE PURCHASE
// ======================================
// Only non-financial fields (supplier and recording user) can change; the
// validator refuses items, quantities, costs and totals. A wrong amount is
// corrected by voiding the purchase and recording a new one, so the books
// show both.
const updatePurchase = async (id, data) => {
  const purchaseId = Number(id);

  const purchase = await prisma.purchases.findUnique({
    where: { id: purchaseId },
  });

  if (!purchase) {
    throw new NotFoundError("Purchase not found");
  }

  if (purchase.status === "VOIDED") {
    throw new ConflictError(`Purchase ${purchaseId} is voided and cannot be changed`);
  }

  // Verify supplier and user exist
  const supplier = await prisma.suppliers.findUnique({
    where: { id: Number(data.supplierId) },
  });

  if (!supplier) {
    throw new NotFoundError("Supplier not found");
  }

  const user = await prisma.users.findUnique({
    where: { id: Number(data.userId) },
  });

  if (!user) {
    throw new NotFoundError("User not found");
  }

  return await prisma.purchases.update({
    where: { id: purchaseId },
    data: {
      supplier_id: Number(data.supplierId),
      user_id: Number(data.userId),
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
// VOID PURCHASE
// ======================================
// Purchases are never deleted (there is no DELETE route). A wrong purchase
// is marked VOIDED (who, when, why) and the stock it added is taken back
// out with OUT movements, all in one transaction.
//
// If some of that stock has already been sold, taking it back out would
// make stock negative, so the void is refused (409) and nothing changes.
// Each decrement is a single conditional UPDATE (quantity >= n), so a sale
// running at the same moment cannot slip in between the check and the
// change.
const voidPurchase = async ({ purchaseId, userId, reason }) => {
  const voidedBy = Number(userId);

  if (!Number.isInteger(voidedBy) || voidedBy <= 0) {
    throw new UnauthorizedError("A logged-in user is required to void a purchase");
  }

  const id = Number(purchaseId);

  return await prisma.$transaction(async (tx) => {
    // Waits for any other void of this purchase to finish first.
    await lockPurchase(tx, id);

    const purchase = await tx.purchases.findUnique({
      where: { id },
      include: { purchase_items: true },
    });

    if (purchase.status === "VOIDED") {
      throw new ConflictError(`Purchase ${id} is already voided`);
    }

    // One decrement per product, even if it was on several lines.
    const quantities = new Map();
    for (const line of purchase.purchase_items) {
      if (line.product_id === null || !line.quantity) continue;
      quantities.set(line.product_id, (quantities.get(line.product_id) ?? 0) + line.quantity);
    }

    for (const [productId, quantity] of quantities) {
      const { count } = await tx.inventory.updateMany({
        where: {
          productId,
          quantity: {
            gte: quantity,
          },
        },
        data: {
          quantity: {
            decrement: quantity,
          },
          updatedAt: new Date(),
        },
      });

      if (count === 0) {
        const inventory = await tx.inventory.findUnique({
          where: { productId },
        });
        const inStock = inventory ? inventory.quantity : 0;

        throw new ConflictError(
          `Cannot void purchase ${id}: it added ${quantity} of product ${productId} but only ${inStock} is left in stock`,
          { productId, needed: quantity, inStock }
        );
      }

      await tx.inventoryMovement.create({
        data: {
          productId,
          quantity,
          type: "OUT",
          reference: `PURCHASE-${id}-VOID`,
        },
      });
    }

    return await tx.purchases.update({
      where: { id },
      data: {
        status: "VOIDED",
        voided_by: voidedBy,
        voided_at: new Date(),
        void_reason: reason,
      },
      include: PURCHASE_INCLUDE,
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
  voidPurchase,
};

