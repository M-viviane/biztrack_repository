// Global error handling. Must be registered LAST in app.js.
//
// Every failure is answered as:
//   { "error": { "code": "...", "message": "...", "details": ... } }
//
// Express 5 sends errors thrown in async handlers here automatically,
// so controllers do not need try/catch.

const {
  AppError,
  ValidationError,
  NotFoundError,
  ConflictError,
} = require("../utils/AppError");

const isProduction = () => process.env.NODE_ENV === "production";

// CHECK constraints from the migrations (20261207120000_consistent_schema
// and 20261208090000_inventory_quantity_not_negative). The validators and
// services check the same rules first (stock is taken with one atomic
// UPDATE in src/services/stockService.js), so these only fire when
// something slips past them.
const STOCK_CHECK_MESSAGE = "Insufficient stock: stock cannot go below 0";
const CHECK_MESSAGES = {
  // Same rule, two names: consistent_schema adds inventory_quantity_check;
  // the stock migration adds inventory_quantity_not_negative only on a
  // database that does not already have an equivalent CHECK.
  inventory_quantity_check: STOCK_CHECK_MESSAGE,
  inventory_quantity_not_negative: STOCK_CHECK_MESSAGE,
  inventory_movements_quantity_check: "Quantity must be greater than 0",
  purchase_items_quantity_check: "Quantity must be greater than 0",
  sale_items_quantity_check: "Quantity must be greater than 0",
  expenses_amount_check: "Expense amount must be greater than 0",
  // 20261208140000_void_and_partial_returns
  sale_items_returned_quantity_check:
    "Cannot return more units than were sold on this sale line",
  sale_return_items_quantity_check: "Quantity must be greater than 0",
  sales_void_details_check:
    "A voided sale needs who voided it, when and why; a completed sale has none",
  purchases_void_details_check:
    "A voided purchase needs who voided it, when and why; a completed purchase has none",
  sale_returns_reason_check: "A return needs a reason",
};
const DEFAULT_CHECK_MESSAGE = "Amounts cannot be negative";

// Postgres 23514 (check_violation). Prisma with the pg adapter reports it as
// P2039 with the driver's error inside meta. Returns the constraint name,
// or null if this is not a check violation.
const checkConstraintName = (err) => {
  const cause = err.meta?.driverAdapterError?.cause;
  if (cause?.originalCode !== "23514") {
    return null;
  }
  const match = /check constraint "([^"]+)"/.exec(cause.originalMessage ?? "");
  return match ? match[1] : "";
};

// Turns known library errors (Prisma, JSON body parser) into AppErrors.
// Returns null for anything we do not recognise.
const toAppError = (err) => {
  if (err instanceof AppError) {
    return err;
  }

  // Prisma: unique constraint failed (e.g. duplicate SKU or email)
  if (err.code === "P2002") {
    const fields =
      err.meta && err.meta.target ? [].concat(err.meta.target) : undefined;
    return new ConflictError(
      "A record with this value already exists",
      fields ? { fields } : null,
    );
  }

  // Prisma: the record to update/delete was not found
  if (err.code === "P2025") {
    return new NotFoundError("Record not found");
  }

  // Prisma: foreign key failed, e.g. a product's category_id points to a
  // row that does not exist. Prisma's own message names tables/constraints,
  // so it is never sent to the client.
  if (err.code === "P2003") {
    return new AppError(
      "Referenced record does not exist.",
      400,
      "BAD_REQUEST",
    );
  }

  // Database CHECK constraint failed: 409, like other database rules.
  // The constraint is named in details; Prisma's message is never sent.
  const constraint = checkConstraintName(err);
  if (constraint !== null) {
    return new ConflictError(
      CHECK_MESSAGES[constraint] ?? DEFAULT_CHECK_MESSAGE,
      constraint ? { constraint } : null,
    );
  }

  // express.json(): the request body is not valid JSON
  if (err.type === "entity.parse.failed") {
    return new ValidationError("Request body is not valid JSON");
  }

  // express.json(): the body is over the 100kb limit set in app.js
  if (err.type === "entity.too.large") {
    return new AppError("Request body is too large", 413, "PAYLOAD_TOO_LARGE");
  }

  return null;
};

// Any request that did not match a route.
const notFoundHandler = (req, res, next) => {
  next(new NotFoundError(`Route ${req.method} ${req.originalUrl} not found`));
};

// Express recognises an error handler by its 4 arguments, so `next` must stay.
const errorHandler = (err, req, res, next) => {
  // Response already started: let Express close the connection.
  if (res.headersSent) {
    return next(err);
  }

  const appError = toAppError(err);

  if (appError) {
    return res.status(appError.statusCode).json({
      error: {
        code: appError.code,
        message: appError.message,
        details: appError.details ?? null,
      },
    });
  }

  // Unknown error = a bug. Log it for us, never show internals to the client.
  console.error(err);

  const body = {
    error: {
      code: "INTERNAL_ERROR",
      message: "Something went wrong",
      details: null,
    },
  };

  if (!isProduction()) {
    // Only outside production, to help while developing.
    body.error.details = { message: err.message };
    body.error.stack = err.stack;
  }

  return res.status(500).json(body);
};

module.exports = {
  errorHandler,
  notFoundHandler,
};
