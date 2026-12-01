const { idParams } = require("./common");

// Users are only read through the API (no create/update endpoints),
// so the only input to check is the :id in the URL.

// Ready to pass to validate()
const userRequests = {
  byId: { params: idParams() },
};

module.exports = {
  userRequests,
};
