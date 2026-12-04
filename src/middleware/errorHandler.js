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
