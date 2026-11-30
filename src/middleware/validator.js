const { ValidationError } = require("../utils/AppError");

// Validates req.body with a Zod schema.
// On failure, passes a ValidationError (400) to the global error handler.
const validate = (schema) => {
  return (req, res, next) => {
    const result = schema.safeParse(req.body ?? {});

    if (!result.success) {
      return next(
        new ValidationError(
          "Validation failed",
          result.error.issues.map((issue) => ({
            field: issue.path.join("."),
            message: issue.message,
          }))
        )
      );
    }

    req.body = result.data;
    next();
  };
};

module.exports = validate;
