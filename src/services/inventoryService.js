const prisma = require("../config/prisma");
const { paginate } = require("../utils/pagination");
const { dateRangeFilter } = require("../validators/listQuery");
const { ConflictError, NotFoundError } = require("../utils/AppError");
const requireUserId = require("../utils/requireUserId");
const { takeStock } = require("./stockService");
const { recordAudit } = require("./auditService");

// Every stock adjustment is written together with its INVENTORY audit row
// (entity id = the product), in one transaction:
//   before { quantity }  ->  after { quantity, movement }
// Both stock changes are single atomic statements, so "before" is exactly
// the saved quantity minus (stock-in) or plus (stock-out) the quantity
// moved. ip is the request IP (req.ip).
const recordStockAudit = (tx, { userId, ip, productId, before, inventory, movement }) =>
  recordAudit(tx, {
    actor: { id: userId, ip },
    action: "UPDATE",
    entity: "INVENTORY",
    entityId: productId,
    before: { quantity: before },
    after: {
      quantity: inventory.quantity,
      movement: {
        id: movement.id,
        type: movement.type,
        quantity: movement.quantity,
        reference: movement.reference,
      },
    },
  });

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
const stockIn = async ({ productId, quantity, reference, userId, ip }) => {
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

  // Transaction: the stock change, its movement and its audit row are
  // saved together.
  return prisma.$transaction(async (tx) => {
    // Create inventory if it does not exist,
    // otherwise increase existing stock
    const inventory = await tx.inventory.upsert({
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
    const movement = await tx.inventoryMovement.create({
      data: {
        productId: productIdNumber,
        quantity: quantityNumber,
        type: "IN",
        reference: reference || null,
        userId: movedBy,
      },
    });

    await recordStockAudit(tx, {
      userId: movedBy,
      ip,
      productId: productIdNumber,
      before: inventory.quantity - quantityNumber,
      inventory,
      movement,
    });

    return {
      inventory,
      movement,
    };
  });
};

// =========================
// STOCK OUT
// =========================
// productId and quantity are already positive integers (checked by Zod).
// userId must be the logged-in user's id (req.user.id), never from the body.
const stockOut = async ({ productId, quantity, reference, userId, ip }) => {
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

  // Transaction: the stock change and its movement are saved together.
  const result = await prisma.$transaction(async (tx) => {
    // Decrease stock atomically (same helper as sales): 409 if there is
    // not enough, even when another stock-out or sale runs at the same time.
    await takeStock(tx, {
      productId: productIdNumber,
      quantity: quantityNumber,
    });

    // The stock as it is now saved (inside the same transaction).
    const updatedInventory = await tx.inventory.findUnique({
      where: {
        productId: productIdNumber,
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

    await recordStockAudit(tx, {
      userId: movedBy,
      ip,
      productId: productIdNumber,
      before: updatedInventory.quantity + quantityNumber,
      inventory: updatedInventory,
      movement,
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
// One page; query is checked by Zod (listInventorySchema).
const getInventory = async ({ page, limit, sort, order }) =>
  paginate("inventory", {
    include: { product: true },
    page,
    limit,
    sort,
    order,
  });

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
// One page; query is checked by Zod (listMovementsSchema).
// startDate / endDate filter on createdAt.
const movementWhere = ({ startDate, endDate }, extra = {}) => {
  const where = { ...extra };
  const createdAt = dateRangeFilter(startDate, endDate);
  if (createdAt) where.createdAt = createdAt;
  return where;
};

const getMovements = async (query) =>
  paginate("inventoryMovement", {
    where: movementWhere(query),
    include: movementInclude,
    page: query.page,
    limit: query.limit,
    sort: query.sort,
    order: query.order,
  });

// =========================
// GET MOVEMENTS BY PRODUCT
// =========================
const getMovementsByProduct = async (productId, query) => {
  // 404 for a product that does not exist IN THIS BUSINESS (the lookup is
  // scoped), like every other route that takes an id: another business's
  // product id answers exactly like a missing one, never an empty 200.
  // Deactivated products still exist, so their history stays readable.
  const product = await prisma.product.findUnique({
    where: { id: Number(productId) },
    select: { id: true },
  });
  if (!product) {
    throw new NotFoundError("Product not found");
  }

  return paginate("inventoryMovement", {
    where: movementWhere(query, { productId: Number(productId) }),
    include: movementInclude,
    page: query.page,
    limit: query.limit,
    sort: query.sort,
    order: query.order,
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
