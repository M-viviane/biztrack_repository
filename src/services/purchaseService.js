const prisma = require("../config/prisma");
const { paginate } = require("../utils/pagination");
const { dateRangeFilter } = require("../validators/listQuery");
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
const { takeStockForLines } = require("./stockService");
const { lockPurchase } = require("./recordLocks");
const {
  changedFields,
  hasChanges,
  purchaseSnapshot,
  recordAudit,
  voidSnapshot,
} = require("./auditService");

// Each change below writes its PURCHASE audit row (CREATE / UPDATE / VOID)
// in the same transaction, so a purchase is never saved without its
// record. ip is the request IP (req.ip), for the log only.

// The recording user, without the password hash.
const USER_SUMMARY = {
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
};

// What a purchase looks like in every read: supplier, recording user,
// lines and who voided it (id and name only).
const PURCHASE_INCLUDE = {
  suppliers: true,
  users: USER_SUMMARY,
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
// ids and quantities are positive integers, unitCost is a money string
// >= 0 with at most 2 decimals, items not empty.
// userId must be the logged-in user's id (req.user.id), never a value
// from the request body.
const createPurchase = async ({ supplierId, userId, items, ip }) => {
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
    const purchaseItems = [];
    for (const { productId, quantity, unitCost, subtotal } of lines) {
      const purchaseItem = await tx.purchaseItem.create({
        data: {
          purchase_id: purchase.id,
          product_id: productId,
          quantity,
          unit_cost: unitCost,
          total_cost: subtotal,
        },
      });
      purchaseItems.push(purchaseItem);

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

    await recordAudit(tx, {
      actor: { id: buyerId, ip },
      action: "CREATE",
      entity: "PURCHASE",
      entityId: purchase.id,
      after: purchaseSnapshot({ ...purchase, purchase_items: purchaseItems }),
    });

    // Return purchase with supplier and user information
    return purchase;
  });
};

// ======================================
// GET ALL PURCHASES
// ======================================
// Voided purchases are listed too (with status VOIDED): nothing disappears.
// One page; query is checked by Zod (listPurchasesSchema).
const getPurchases = async ({ page, limit, sort, order, startDate, endDate }) => {
  const where = {};
  const purchaseDate = dateRangeFilter(startDate, endDate);
  if (purchaseDate) where.purchase_date = purchaseDate;

  return paginate("purchase", {
    where,
    include: PURCHASE_INCLUDE,
    page,
    limit,
    sort,
    order,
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
// Only the supplier can be changed. The user who recorded the purchase
// never changes, so the record stays attributed to whoever made it.
// Items, quantities, costs, totals, status and void details cannot be
// changed (the validator refuses them): a wrong amount is corrected by
// voiding the purchase and recording a new one, so the books show both.
// actor = { id, ip } of the logged-in user (auditService.actorFromRequest).
const updatePurchase = async (id, data, actor) => {
  const purchaseId = Number(id);
  requireUserId(actor && actor.id, "update a purchase");

  return prisma.$transaction(async (tx) => {
    // 404 if missing. The lock also waits for a void of this purchase
    // running right now, so a purchase voided a moment ago is seen as
    // voided below (409), and "before" in the audit row is exact.
    await lockPurchase(tx, purchaseId);

    const purchase = await tx.purchase.findUnique({
      where: { id: purchaseId },
    });

    if (purchase.status === "VOIDED") {
      throw new ConflictError(
        `Purchase ${purchaseId} is voided and cannot be changed`,
      );
    }

    // Verify the supplier exists
    const supplier = await tx.supplier.findUnique({
      where: { id: Number(data.supplierId) },
    });

    if (!supplier) {
      throw new NotFoundError("Supplier not found");
    }

    // The status stays part of the WHERE, as a second guard.
    const updated = await tx.purchase.update({
      where: { id: purchaseId, status: "COMPLETED" },
      data: {
        supplier_id: Number(data.supplierId),
      },
      include: {
        suppliers: true,
        users: USER_SUMMARY,
      },
    });

    // Same supplier as before: nothing changed, so no audit row.
    const changes = changedFields(purchase, updated, ["supplier_id"]);
    if (hasChanges(changes)) {
      await recordAudit(tx, {
        actor,
        action: "UPDATE",
        entity: "PURCHASE",
        entityId: purchaseId,
        before: changes.before,
        after: changes.after,
      });
    }

    return updated;
  });
};

// ======================================
// VOID PURCHASE
// ======================================
// Purchases are never deleted (DELETE answers 405). A wrong purchase is
// marked VOIDED (who, when, why) and the stock it added is taken back out
// with OUT movements, all in one transaction.
//
// Stock is taken with the same atomic helper as sales (stockService.js):
// one UPDATE ... WHERE quantity >= n per product, in product id order. If
// some of the stock has already been sold, the void is refused (409) and
// the transaction undoes everything, so a purchase is never half reversed
// and stock never goes below 0.
// reason is already trimmed and checked by Zod.
const voidPurchase = async ({ purchaseId, userId, reason, ip }) => {
  const voidedBy = requireUserId(userId, "void a purchase");
  const id = Number(purchaseId);

  return await prisma.$transaction(async (tx) => {
    // 404 if missing; otherwise waits for any other void of this purchase.
    await lockPurchase(tx, id);

    const purchase = await tx.purchase.findUnique({
      where: { id },
      include: { purchase_items: true },
    });

    if (purchase.status === "VOIDED") {
      throw new ConflictError(`Purchase ${id} is already voided`);
    }

    const lines = purchase.purchase_items.map((line) => ({
      productId: line.product_id,
      quantity: line.quantity,
    }));

    try {
      // The same product on two lines is taken once, for the total.
      await takeStockForLines(tx, lines);
    } catch (error) {
      if (!(error instanceof ConflictError) || !error.details) {
        throw error;
      }
      const { productId, required, available } = error.details;
      throw new ConflictError(
        `Cannot void purchase ${id}: insufficient stock for product ${productId} (required ${required}, available ${available})`,
        { productId, required, available },
      );
    }

    // One OUT movement per product, for the total taken.
    const totals = new Map();
    for (const { productId, quantity } of lines) {
      totals.set(productId, (totals.get(productId) ?? 0) + quantity);
    }
    for (const [productId, quantity] of totals) {
      await tx.inventoryMovement.create({
        data: {
          productId,
          quantity,
          type: "OUT",
          reference: `PURCHASE-${id}-VOID`,
          userId: voidedBy,
        },
      });
    }

    const voided = await tx.purchase.update({
      where: { id },
      data: {
        status: "VOIDED",
        voided_by: voidedBy,
        voided_at: new Date(),
        void_reason: reason,
      },
      include: PURCHASE_INCLUDE,
    });

    await recordAudit(tx, {
      actor: { id: voidedBy, ip },
      action: "VOID",
      entity: "PURCHASE",
      entityId: id,
      before: voidSnapshot(purchase),
      after: {
        ...voidSnapshot(voided),
        removedStock: [...totals].map(([product_id, quantity]) => ({
          product_id,
          quantity,
        })),
      },
    });

    return voided;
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
