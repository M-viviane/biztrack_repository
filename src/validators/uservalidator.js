const { idParams } = require("./common");

// The only input on user routes is the :id in the URL
// (deactivate / activate take no body).

// Ready to pass to validate()
const userRequests = {
  byId: { params: idParams() },
};

module.exports = {
  userRequests,
};
