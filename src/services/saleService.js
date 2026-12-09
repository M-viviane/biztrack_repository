const prisma = require("../config/prisma");
const {
  ConflictError,
  NotFoundError,
  UnauthorizedError,
} = require("../utils/AppError");
const { lockSale } = require("./recordLocks");

// userId must be the logged-in user's id (req.user.id), never a value
// from the request body.
const requireUserId = (userId, action) => {
  const id = Number(userId);

  if (!Number.isInteger(id) || id <= 0) {
    throw new UnauthorizedError(`A logged-in user is required to ${action}`);
  }

  return id;
};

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

// Puts units back into stock and records the IN movement.
const restock = async (tx, productId, quantity, reference) => {
  await tx.inventory.upsert({
    where: {
      productId,
    },
    update: {
      quantity: {
        increment: quantity,
      },
      updatedAt: new Date(),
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
    },
  });
};

// =========================
// CREATE SALE
// =========================
// items are already checked by Zod (at least one, each with a positive
// integer productId and quantity).
const createSale = async ({ userId, items }) => {
  const sellerId = requireUserId(userId, "record a sale");

  const result = await prisma.$transaction(async (tx) => {
    let totalAmount = 0;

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
// VOID SALE
// =========================
// A wrong sale is never deleted. It is marked VOIDED (who, when, why) and
// every unit still out with the customer goes back into stock with an IN
// movement. Units already brought back by a partial return were restocked
// then, so they are not added twice. All of it happens in one transaction:
// either everything is reversed or nothing is.
const voidSale = async ({ saleId, userId, reason }) => {
  const voidedBy = requireUserId(userId, "void a sale");
  const id = Number(saleId);

  return await prisma.$transaction(async (tx) => {
    // Waits for any other void/return on this sale to finish first.
    await lockSale(tx, id);

    const sale = await tx.sales.findUnique({
      where: { id },
      include: { sale_items: true },
    });

    if (sale.status === "VOIDED") {
      throw new ConflictError(`Sale ${id} is already voided`);
    }

    for (const line of sale.sale_items) {
      const stillOut = (line.quantity ?? 0) - line.returned_quantity;

      if (line.product_id !== null && stillOut > 0) {
        await restock(tx, line.product_id, stillOut, `SALE-${id}-VOID`);
      }
    }

    return await tx.sales.update({
      where: { id },
      data: {
        status: "VOIDED",
        voided_by: voidedBy,
        voided_at: new Date(),
        void_reason: reason,
      },
      include: SALE_INCLUDE,
    });
  });
};

// =========================
// PARTIAL RETURN
// =========================
// Some units of some lines come back. The sale stays COMPLETED; the return
// is stored with its refund (quantity x the price the line was sold at),
// which the reports subtract from revenue, and the units go back into
// stock with IN movements.
//
// items: [{ saleItemId, quantity }] already checked by Zod. Lines are
// named by sale line id (not product id) because one sale can hold the
// same product on two lines at different prices.
const createSaleReturn = async ({ saleId, userId, reason, items }) => {
  const recordedBy = requireUserId(userId, "record a return");
  const id = Number(saleId);

  // The same line twice in one request counts as one line.
  const quantities = new Map();
  for (const item of items) {
    const lineId = Number(item.saleItemId);
    quantities.set(lineId, (quantities.get(lineId) ?? 0) + Number(item.quantity));
  }

  return await prisma.$transaction(async (tx) => {
    // Waits for any other void/return on this sale to finish first, so two
    // returns can never bring back more than was sold.
    await lockSale(tx, id);

    const sale = await tx.sales.findUnique({
      where: { id },
      include: { sale_items: true },
    });

    if (sale.status === "VOIDED") {
      throw new ConflictError(
        `Sale ${id} is voided; its stock was already reversed`
      );
    }

    const linesById = new Map(sale.sale_items.map((line) => [line.id, line]));
    const returnLines = [];
    let totalAmount = 0;

    for (const [lineId, quantity] of quantities) {
      const line = linesById.get(lineId);

      if (!line) {
        throw new NotFoundError(`Sale line ${lineId} is not part of sale ${id}`);
      }

      if (line.product_id === null || line.quantity === null) {
        throw new ConflictError(
          `Sale line ${lineId} has no product or quantity and cannot be returned`
        );
      }

      const returnable = line.quantity - line.returned_quantity;

      if (quantity > returnable) {
        throw new ConflictError(
          `Only ${returnable} unit(s) of sale line ${lineId} can still be returned`
        );
      }

      const unitPrice = Number(line.unit_price ?? 0);
      const totalPrice = quantity * unitPrice;
      totalAmount += totalPrice;

      returnLines.push({
        sale_item_id: lineId,
        product_id: line.product_id,
        quantity,
        unit_price: unitPrice,
        total_price: totalPrice,
      });
    }

    const saleReturn = await tx.sale_returns.create({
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
      await tx.sale_items.update({
        where: { id: line.sale_item_id },
        data: {
          returned_quantity: {
            increment: line.quantity,
          },
        },
      });

      await restock(
        tx,
        line.product_id,
        line.quantity,
        `SALE-${id}-RETURN-${saleReturn.id}`
      );
    }

    return saleReturn;
  });
};

// =========================
// GET ALL SALES
// =========================
// Voided sales are listed too (with status VOIDED): nothing disappears.
const getSales = async () => {
  return await prisma.sales.findMany({
    include: SALE_INCLUDE,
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