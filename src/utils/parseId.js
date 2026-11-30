const { ValidationError } = require("./AppError");

// Turns a URL parameter (e.g. req.params.id) into a positive integer.
// Throws a 400 ValidationError if it is not one.
const parseId = (value, field = "id") => {
  const id = Number(value);

  if (!Number.isInteger(id) || id <= 0) {
    throw new ValidationError(`Invalid ${field}`, [
      { field, message: "Must be a positive integer" },
    ]);
  }

  return id;
};

module.exports = parseId;
