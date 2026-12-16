const prisma = require("../config/prisma");
const { paginate } = require("../utils/pagination");
const { ConflictError, NotFoundError } = require("../utils/AppError");
const requireUserId = require("../utils/requireUserId");
const { toMoneyOrNull } = require("../utils/money");
const { lockProduct } = require("./recordLocks");
const {
  changedFields,
  hasChanges,
  productSnapshot,
  recordAudit,
} = require("./auditService");

// Every change below is written together with its audit row, in one
// transaction (src/services/auditService.js). actor = { id, ip } of the
// logged-in user (auditService.actorFromRequest); without one, nothing is
// written (401).

// A product may only be put in a category that exists AND is active.
// - no such category  -> 404
// - retired category  -> 409 (the database would accept it, because a
//   soft-deleted row still exists, so it must be checked here)
// null/undefined means "no category" and is always allowed.
const checkCategoryIsUsable = async (categoryId) => {
  if (categoryId === null || categoryId === undefined) {
    return;
  }

  const category = await prisma.category.findUnique({
    where: { id: Number(categoryId) },
  });

  if (!category) {
    throw new NotFoundError(`Category ${categoryId} not found`);
  }

  if (!category.isActive) {
    throw new ConflictError(
      `Category ${categoryId} is inactive and cannot be used`,
    );
  }
};

// Prices go through toMoneyOrNull: missing (null/undefined) -> null,
// anything else -> an exact Decimal. Not a truthiness check: a price of 0
// must stay 0, not become null.

// CREATE PRODUCT
const createProduct = async (data, actor) => {
  requireUserId(actor && actor.id, "create a product");
  await checkCategoryIsUsable(data.category_id);

  return prisma.$transaction(async (tx) => {
    const product = await tx.product.create({
      data: {
        name: data.name,
        sku: data.sku,
        category_id: data.category_id ? Number(data.category_id) : null,
        cost_price: toMoneyOrNull(data.cost_price),
        selling_price: toMoneyOrNull(data.selling_price),
        unit: data.unit,
        description: data.description,
        isActive: true,
      },
    });

    await recordAudit(tx, {
      actor,
      action: "CREATE",
      entity: "PRODUCT",
      entityId: product.id,
      after: productSnapshot(product),
    });

    return product;
  });
};

// Prisma "contains" becomes SQL ILIKE %text% WITHOUT escaping, so % and _
// in the search would be wildcards ("%" would match every product).
// Escaped with a backslash (PostgreSQL's default LIKE escape), they are
// searched as plain characters.
const likeLiteral = (text) => text.replace(/[\\%_]/g, (char) => `\\${char}`);

// LIST PRODUCTS (one page). query is checked by Zod (listProductsSchema).
// Active products unless isActive=false is asked (ADMIN only, checked in
// the controller). search matches the name OR the SKU, any case.
const getProducts = async ({
  page,
  limit,
  sort,
  order,
  search,
  categoryId,
  isActive = true,
}) => {
  const where = { isActive };
  if (categoryId !== undefined) where.category_id = categoryId;
  if (search !== undefined) {
    const text = likeLiteral(search);
    where.OR = [
      { name: { contains: text, mode: "insensitive" } },
      { sku: { contains: text, mode: "insensitive" } },
    ];
  }

  return paginate("product", { where, page, limit, sort, order });
};

// GET PRODUCT BY ID
// Retired products are hidden unless includeRetired is true
// (used for admins, so they can look one up before restoring it).
const getProductById = async (id, { includeRetired = false } = {}) => {
  const where = { id: Number(id) };

  if (!includeRetired) {
    where.isActive = true;
  }

  const product = await prisma.product.findUnique({
    where,
  });

  return product;
};

// Builds the update data from ONLY the fields that were sent.
// A field that is missing from the request (undefined) is left unchanged,
// so updating just the name keeps the prices, SKU and category.
// `!== undefined` (not a truthiness check) means a price of 0 is kept as 0.
const buildProductUpdate = (data) => {
  const update = {};

  const textFields = ["name", "sku", "unit", "description"];
  const moneyFields = ["cost_price", "selling_price"];

  for (const field of textFields) {
    if (data[field] !== undefined) {
      update[field] = data[field];
    }
  }

  if (data.category_id !== undefined) {
    update.category_id =
      data.category_id === null ? null : Number(data.category_id);
  }

  for (const field of moneyFields) {
    if (data[field] !== undefined) {
      update[field] = toMoneyOrNull(data[field]);
    }
  }

  return update;
};

const retiredProductError = () =>
  new ConflictError("Product is retired and cannot be edited");

// UPDATE PRODUCT
// Returns null when no product has this id.
// Retired (inactive) products cannot be edited (409).
// The audit row holds only the fields that really changed, e.g. a price
// change is { selling_price: "10.00" } -> { selling_price: "12.00" }. If
// every value sent equals the saved one, no row is written.
const updateProduct = async (id, data, actor) => {
  const productId = Number(id);
  const update = buildProductUpdate(data);

  // Nothing to change: just report the product's current state.
  if (Object.keys(update).length === 0) {
    const existing = await prisma.product.findUnique({
      where: { id: productId },
    });

    if (!existing) {
      return null;
    }

    if (!existing.isActive) {
      throw retiredProductError();
    }

    return existing;
  }

  requireUserId(actor && actor.id, "update a product");

  // Only check the category when it is being changed.
  await checkCategoryIsUsable(update.category_id);

  return prisma.$transaction(async (tx) => {
    // Lock the row so the "before" read below is exactly what is replaced.
    if (!(await lockProduct(tx, productId))) {
      return null;
    }

    const before = await tx.product.findUnique({
      where: { id: productId },
    });

    // One conditional write: the database only updates the row if it is
    // still active at that moment. There is no gap between "check" and
    // "update" for a DELETE to slip into.
    const result = await tx.product.updateMany({
      where: {
        id: productId,
        isActive: true,
      },
      data: update,
    });

    if (result.count === 0) {
      // The row exists (it is locked), so it is retired.
      throw retiredProductError();
    }

    // The product as it is now saved.
    const after = await tx.product.findUnique({
      where: { id: productId },
    });

    const changes = changedFields(before, after, Object.keys(update));
    if (hasChanges(changes)) {
      await recordAudit(tx, {
        actor,
        action: "UPDATE",
        entity: "PRODUCT",
        entityId: productId,
        before: changes.before,
        after: changes.after,
      });
    }

    return after;
  });
};

// Switches a product between active and retired with ONE conditional
// write: the row only changes if it is still in the starting state.
// - changed          -> returns the product
// - no such product  -> returns null (404)
// - already in the target state -> throws a 409, and nothing is written
// The audit row is { isActive: before } -> { isActive: after }: the
// conditional write itself proves what the state was, so no extra read.
const setProductActive = async (id, isActive, alreadyMessage, actor) => {
  const productId = Number(id);
  requireUserId(actor && actor.id, "retire or restore a product");

  try {
    return await prisma.$transaction(async (tx) => {
      // ONE write on success: change the row only if it is still in the
      // starting state, and get the updated product back.
      const product = await tx.product.update({
        where: {
          id: productId,
          isActive: !isActive,
        },
        data: {
          isActive,
        },
      });

      await recordAudit(tx, {
        actor,
        action: "UPDATE",
        entity: "PRODUCT",
        entityId: productId,
        before: { isActive: !isActive },
        after: { isActive },
      });

      return product;
    });
  } catch (error) {
    // P2025 means Prisma did not find a matching product.
    if (error.code !== "P2025") {
      throw error;
    }

    // Check whether the product exists.
    const product = await prisma.product.findUnique({
      where: {
        id: productId,
      },
    });

    if (!product) {
      return null;
    }

    // The product exists, but its status is already what was requested.
    throw new ConflictError(alreadyMessage);
  }
};

// DELETE PRODUCT (SOFT DELETE)
// The row is kept so past sales and purchases still point to it.
// Returns null when no product has this id; 409 if already retired.
const deleteProduct = async (id, actor) =>
  setProductActive(id, false, "Product is already retired", actor);

// RESTORE PRODUCT (UNDO SOFT DELETE)
// Brings a retired product back so it can be sold and purchased again.
// Returns null when no product has this id; 409 if already active.
const restoreProduct = async (id, actor) =>
  setProductActive(id, true, "Product is already active", actor);

module.exports = {
  createProduct,
  getProducts,
  getProductById,
  updateProduct,
  deleteProduct,
  restoreProduct,
};
