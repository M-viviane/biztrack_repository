const prisma = require("../config/prisma");
const { paginate } = require("../utils/pagination");
const { dateRangeFilter } = require("../validators/listQuery");
const { ConflictError, NotFoundError } = require("../utils/AppError");
const requireUserId = require("../utils/requireUserId");
const {
  assertMoneyInRange,
  lineTotal,
  sumMoney,
  toMoney,
  toMoneyOrNull,
} = require("../utils/money");
const { takeStockForLines } = require("./stockService");
const { lockSale } = require("./recordLocks");
const {
  recordAudit,
  saleReturnSnapshot,
  saleSnapshot,
  voidSnapshot,
} = require("./auditService");

// Each action below writes its audit row (SALE CREATE / SALE VOID /
// SALE_RETURN CREATE) inside its own transaction, after the stock work, so
// a sale is never saved without its record and the atomic stock handling
// is unchanged. ip is the request IP (req.ip), for the log only.

// What a sale looks like in every read: its lines, its returns and who
// voided it (only id and name, never the password hash).
const SALE_INCLUDE = {
  sale_items: {
    include: {
      product: true,
    },
  },
  sale_returns: {
    include: {
      sale_return_items: true,
    },
    orderBy: {
      id: "asc",
    },
  },
  voidedBy: {
    select: {
      id: true,
      name: true,
    },
  },
};

// Puts units back into stock and records the IN movement for the user who
// did it. Adding stock can never break the quantity >= 0 CHECK, so a plain
// increment is safe here; taking stock goes through stockService.js.
const restock = async (tx, { productId, quantity, reference, userId }) => {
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

  await tx.inventoryMovement.create({
    data: {
      productId,
      quantity,
      type: "IN",
      reference,
      userId,
    },
  });
};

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
const createSale = async ({ userId, items, ip }) => {
  const sellerId = requireUserId(userId, "record a sale");

  // The same product on two lines becomes one line (stock, price and cost
  // are then checked and saved once per product).
  const lines = mergeLines(items);

  const result = await prisma.$transaction(async (tx) => {
    // Load every product of the sale in ONE query.
    const products = await tx.product.findMany({
      where: { id: { in: lines.map((line) => line.productId) } },
    });
    const productById = new Map(products.map((product) => [product.id, product]));

    // One entry per product, priced once, so the sale total and its lines
    // always use the same price. Money is Decimal, never a JS float.
    const priced = [];

    // Check products and prices (stock is taken atomically below)
    for (const { productId, quantity } of lines) {
      const product = productById.get(productId);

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

      const unitPrice = toMoney(product.selling_price);
      const subtotal = lineTotal(unitPrice, quantity);
      assertMoneyInRange(subtotal, `Line total for product ${productId}`);

      priced.push({
        productId,
        quantity,
        unitPrice,
        subtotal,
        // The cost NOW, kept with the sale: profit stays right after the
        // product's cost changes. null = the product has no cost set.
        unitCost: toMoneyOrNull(product.cost_price),
      });
    }

    const totalAmount = sumMoney(priced.map((line) => line.subtotal));
    assertMoneyInRange(totalAmount, "Sale total");

    // Take the stock atomically, before anything is written: one
    // UPDATE ... WHERE quantity >= n per product (src/services/stockService.js).
    // If any product does not have enough left (even because another
    // cashier just sold it), or has no inventory row, this throws a 409 and
    // the whole sale is undone.
    await takeStockForLines(tx, lines);

    // Create sale
    const sale = await tx.sale.create({
      data: {
        user_id: sellerId,
        total_amount: totalAmount,
        // sale_date and created_at default to now() in the database.
      },
    });

    // Create sale items and stock movements (the stock was taken above)
    const saleItems = [];
    for (const { productId, quantity, unitPrice, subtotal, unitCost } of priced) {
      // Create sale item
      const saleItem = await tx.saleItem.create({
        data: {
          sale_id: sale.id,
          product_id: productId,
          quantity,
          unit_price: unitPrice,
          total_price: subtotal,
          unit_cost: unitCost,
        },
      });
      saleItems.push(saleItem);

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

    await recordAudit(tx, {
      actor: { id: sellerId, ip },
      action: "CREATE",
      entity: "SALE",
      entityId: sale.id,
      after: saleSnapshot({ ...sale, sale_items: saleItems }),
    });

    return sale;
  });

  return result;
};

// =========================
// VOID SALE
// =========================
// A wrong sale is never deleted. It is marked VOIDED (who, when, why) and
// every unit still out with the customer goes back into stock with an IN
// movement. Units already brought back by a partial return were restocked
// then, so they are not added twice. All of it happens in one transaction:
// either everything is reversed or nothing is.
// reason is already trimmed and checked by Zod.
const voidSale = async ({ saleId, userId, reason, ip }) => {
  const voidedBy = requireUserId(userId, "void a sale");
  const id = Number(saleId);

  return await prisma.$transaction(async (tx) => {
    // 404 if missing; otherwise waits for any other void/return on this
    // sale to finish, then reads its result.
    await lockSale(tx, id);

    const sale = await tx.sale.findUnique({
      where: { id },
      include: { sale_items: true },
    });

    if (sale.status === "VOIDED") {
      throw new ConflictError(`Sale ${id} is already voided`);
    }

    const restocked = [];
    for (const line of sale.sale_items) {
      const stillOut = line.quantity - line.returned_quantity;

      if (stillOut > 0) {
        await restock(tx, {
          productId: line.product_id,
          quantity: stillOut,
          reference: `SALE-${id}-VOID`,
          userId: voidedBy,
        });
        restocked.push({ product_id: line.product_id, quantity: stillOut });
      }
    }

    const voided = await tx.sale.update({
      where: { id },
      data: {
        status: "VOIDED",
        voided_by: voidedBy,
        voided_at: new Date(),
        void_reason: reason,
      },
      include: SALE_INCLUDE,
    });

    await recordAudit(tx, {
      actor: { id: voidedBy, ip },
      action: "VOID",
      entity: "SALE",
      entityId: id,
      before: voidSnapshot(sale),
      after: { ...voidSnapshot(voided), restocked },
    });

    return voided;
  });
};

// =========================
// PARTIAL RETURN
// =========================
// Some units of some lines come back. The sale stays COMPLETED; the return
// is stored with its refund (quantity x the price the line was sold at,
// never a price from the client), which the reports subtract from revenue,
// and the units go back into stock with IN movements.
//
// items: [{ saleItemId, quantity }] already checked by Zod. Lines are
// named by sale line id (not product id) so each refund uses that line's
// own price and cost.
const createSaleReturn = async ({ saleId, userId, reason, items, ip }) => {
  const recordedBy = requireUserId(userId, "record a return");
  const id = Number(saleId);

  // The same line twice in one request counts as one line, so the check
  // below covers the total asked for.
  const quantities = new Map();
  for (const item of items) {
    const lineId = Number(item.saleItemId);
    quantities.set(lineId, (quantities.get(lineId) ?? 0) + Number(item.quantity));
  }

  return await prisma.$transaction(async (tx) => {
    // 404 if missing; otherwise waits for any other void/return on this
    // sale, so two returns can never bring back more than was sold.
    await lockSale(tx, id);

    const sale = await tx.sale.findUnique({
      where: { id },
      include: { sale_items: true },
    });

    if (sale.status !== "COMPLETED") {
      throw new ConflictError(
        `Sale ${id} is voided; its stock was already reversed`,
      );
    }

    const linesById = new Map(sale.sale_items.map((line) => [line.id, line]));
    const returnLines = [];

    for (const [lineId, quantity] of quantities) {
      const line = linesById.get(lineId);

      if (!line) {
        throw new NotFoundError(`Sale line ${lineId} is not part of sale ${id}`);
      }

      const returnable = line.quantity - line.returned_quantity;

      if (quantity > returnable) {
        throw new ConflictError(
          `Only ${returnable} unit(s) of sale line ${lineId} can still be returned`,
          { saleItemId: lineId, requested: quantity, returnable },
        );
      }

      const unitPrice = toMoney(line.unit_price);

      returnLines.push({
        sale_item_id: lineId,
        product_id: line.product_id,
        quantity,
        unit_price: unitPrice,
        total_price: lineTotal(unitPrice, quantity),
      });
    }

    // Never more than the sale total, which already fits DECIMAL(12,2).
    const totalAmount = sumMoney(returnLines.map((line) => line.total_price));

    const saleReturn = await tx.saleReturn.create({
      data: {
        sale_id: id,
        user_id: recordedBy,
        reason,
        total_amount: totalAmount,
        sale_return_items: {
          create: returnLines,
        },
      },
      include: {
        sale_return_items: true,
      },
    });

    for (const line of returnLines) {
      await tx.saleItem.update({
        where: { id: line.sale_item_id },
        data: {
          returned_quantity: {
            increment: line.quantity,
          },
        },
      });

      await restock(tx, {
        productId: line.product_id,
        quantity: line.quantity,
        reference: `SALE-${id}-RETURN-${saleReturn.id}`,
        userId: recordedBy,
      });
    }

    await recordAudit(tx, {
      actor: { id: recordedBy, ip },
      action: "CREATE",
      entity: "SALE_RETURN",
      entityId: saleReturn.id,
      after: saleReturnSnapshot(saleReturn),
    });

    return saleReturn;
  });
};

// =========================
// GET ALL SALES
// =========================
// Voided sales are listed too (with status VOIDED): nothing disappears.
// One page; query is checked by Zod (listSalesSchema).
const getSales = async ({ page, limit, sort, order, startDate, endDate }) => {
  const where = {};
  const saleDate = dateRangeFilter(startDate, endDate);
  if (saleDate) where.sale_date = saleDate;

  return paginate("sale", {
    where,
    include: SALE_INCLUDE,
    page,
    limit,
    sort,
    order,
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
    include: SALE_INCLUDE,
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
  voidSale,
  createSaleReturn,
  getSales,
  getSaleById,
};
