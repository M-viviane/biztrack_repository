const { UnauthorizedError } = require("./AppError");

// Records (sales, purchases, stock movements) are always attributed to the
// LOGGED-IN user: pass req.user.id, never an id from the request body.
// Returns it as a number, or throws 401 if there is no valid user id.
const requireUserId = (userId, action = "do this") => {
  const id = Number(userId);

  if (!Number.isInteger(id) || id <= 0) {
    throw new UnauthorizedError(`A logged-in user is required to ${action}`);
  }

  return id;
};

module.exports = requireUserId;
