const crypto = require("node:crypto");
const bcrypt = require("bcrypt");

// bcrypt work factor for every password we store.
const BCRYPT_COST = 12;

const hashPassword = (password) => bcrypt.hash(password, BCRYPT_COST);

// A one-time password an admin hands to a user (new account or reset).
// 16 random URL-safe characters (~96 bits). The user must change it at
// their first login.
const generateTemporaryPassword = () =>
  crypto.randomBytes(12).toString("base64url");

module.exports = {
  BCRYPT_COST,
  hashPassword,
  generateTemporaryPassword,
};
