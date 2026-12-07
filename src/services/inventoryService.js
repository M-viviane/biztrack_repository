const prisma = require("../config/prisma");
const { ConflictError, NotFoundError } = require("../utils/AppError");
const requireUserId = require("../utils/requireUserId");

// Shown with every movement: who moved the stock (never email/password).
const movementInclude = {
  product: true,
  user: {
    select: { id: true, name: true },
  },
};

// =========================
// STOCK IN
// =========================
// productId and quantity are already positive integers (checked by Zod).
// userId must be the logged-in user's id (req.user.id), never from the body.
const stockIn = async ({ productId, quantity, reference, userId }) => {
  const movedBy = requireUserId(userId, "move stock");
  const productIdNumber = Number(productId);
  const quantityNumber = Number(quantity);

  // Check if product exists
  const product = await prisma.product.findUnique({
    where: {
      id: productIdNumber,
    },
  });

  if (!product) {
    throw new NotFoundError("Product not found");
  }

  // Retired products cannot receive new stock.
  // (Stock-out is still allowed so leftover stock can be written off.)
  if (!product.isActive) {
    throw new ConflictError("Product is inactive and cannot receive new stock");
  }

  // Create inventory if it does not exist,
  // otherwise increase existing stock
  const inventory = await prisma.inventory.upsert({
    where: {
      productId: productIdNumber,
    },
    update: {
      quantity: {
        increment: quantityNumber,
      },
    },
    create: {
      productId: productIdNumber,
      quantity: quantityNumber,
    },
  });

  // Record stock movement
  const movement = await prisma.inventoryMovement.create({
    data: {
      productId: productIdNumber,
      quantity: quantityNumber,
      type: "IN",
      reference: reference || null,
      userId: movedBy,
    },
  });

  return {
    inventory,
    movement,
  };
};

// =========================
// STOCK OUT
// =========================
// productId and quantity are already positive integers (checked by Zod).
// userId must be the logged-in user's id (req.user.id), never from the body.
const stockOut = async ({ productId, quantity, reference, userId }) => {
  const movedBy = requireUserId(userId, "move stock");
  const productIdNumber = Number(productId);
  const quantityNumber = Number(quantity);

  // Check if product exists
  const product = await prisma.product.findUnique({
    where: {
      id: productIdNumber,
    },
  });

  if (!product) {
    throw new NotFoundError("Product not found");
  }

  // Transaction
  const result = await prisma.$transaction(async (tx) => {
    // Find inventory
    const inventory = await tx.inventory.findUnique({
      where: {
        productId: productIdNumber,
      },
    });

    if (!inventory) {
      throw new ConflictError("Inventory record not found");
    }

    // Prevent negative stock
    if (inventory.quantity < quantityNumber) {
      throw new ConflictError(
        `Insufficient stock. Available quantity: ${inventory.quantity}`,
      );
    }

    // Decrease stock. A parallel stock-out that got here first makes the
    // database refuse to go below 0 (CHECK); errorHandler answers 409.
    // updatedAt is set by Prisma (@updatedAt).
    const updatedInventory = await tx.inventory.update({
      where: {
        productId: productIdNumber,
      },
      data: {
        quantity: {
          decrement: quantityNumber,
        },
      },
    });

    // Record stock movement
    const movement = await tx.inventoryMovement.create({
      data: {
        productId: productIdNumber,
        quantity: quantityNumber,
        type: "OUT",
        reference: reference || null,
        userId: movedBy,
      },
    });

    return {
      inventory: updatedInventory,
      movement,
    };
  });

  return result;
};

// =========================
// GET ALL INVENTORY
// =========================
const getInventory = async () => {
  return await prisma.inventory.findMany({
    include: {
      product: true,
    },
    orderBy: {
      id: "asc",
    },
  });
};

// =========================
// GET INVENTORY BY PRODUCT
// =========================
const getInventoryByProduct = async (productId) => {
  const inventory = await prisma.inventory.findUnique({
    where: {
      productId: Number(productId),
    },
    include: {
      product: true,
    },
  });

  if (!inventory) {
    throw new NotFoundError("Inventory not found for this product");
  }

  return inventory;
};

// =========================
// GET ALL MOVEMENTS
// =========================
const getMovements = async () => {
  return await prisma.inventoryMovement.findMany({
    include: movementInclude,
    orderBy: {
      createdAt: "asc",
    },
  });
};

// =========================
// GET MOVEMENTS BY PRODUCT
// =========================
const getMovementsByProduct = async (productId) => {
  return await prisma.inventoryMovement.findMany({
    where: {
      productId: Number(productId),
    },
    include: movementInclude,
    orderBy: {
      createdAt: "asc",
    },
  });
};

// =========================
// EXPORT
// =========================
module.exports = {
  stockIn,
  stockOut,
  getInventory,
  getInventoryByProduct,
  getMovements,
  getMovementsByProduct,
};
