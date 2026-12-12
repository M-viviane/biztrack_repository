const { ValidationError } = require("../utils/AppError");

// Checks a request against Zod schemas BEFORE it reaches the controller:
//
//   validate({ params: idParams(), body: updateProductSchema })
//
// - Any of body, params and query can be given.
// - All locations are checked, so the client sees every problem at once.
// - Valid data REPLACES the original: numbers in URLs become numbers and
//   unknown fields are stripped (z.object drops keys it does not know).
// - Invalid data becomes a 400 VALIDATION_ERROR via the error handler.

const LOCATIONS = ["params", "query", "body"];

const validate = (schemas) => {
  // Catch wiring mistakes when the app starts, not on the first request.
  if (
    !schemas ||
    typeof schemas !== "object" ||
    typeof schemas.safeParse === "function"
  ) {
    throw new TypeError("validate() expects { body, params, query } schemas");
  }

  const unknown = Object.keys(schemas).filter(
    (key) => !LOCATIONS.includes(key),
  );
  if (unknown.length > 0) {
    throw new TypeError(
      `validate() got unknown location(s): ${unknown.join(", ")}`,
    );
  }

  return (req, res, next) => {
    const details = [];
    const parsed = {};

    for (const location of LOCATIONS) {
      const schema = schemas[location];
      if (!schema) continue;

      const result = schema.safeParse(req[location] ?? {});

      if (result.success) {
        parsed[location] = result.data;
        continue;
      }

      for (const issue of result.error.issues) {
        details.push({
          location,
          field: issue.path.length > 0 ? issue.path.join(".") : location,
          message: issue.message,
        });
      }
    }

    if (details.length > 0) {
      return next(new ValidationError("Validation failed", details));
    }

    if (parsed.params) req.params = parsed.params;
    if (parsed.body) req.body = parsed.body;
    if (parsed.query) {
      // Express 5 makes req.query a getter, so plain assignment is ignored.
      Object.defineProperty(req, "query", {
        value: parsed.query,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    }

    next();
  };
};

module.exports = validate;
