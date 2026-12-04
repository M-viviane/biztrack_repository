const { z } = require("zod");

const { idParams } = require("./common");
const { emailField } = require("./authvalidator");

// The roles an admin can give. They must exist in the roles table
// (created by `npm run db:seed`).
const ROLE_NAMES = ["ADMIN", "MANAGER", "STAFF"];

const roleField = z.enum(ROLE_NAMES, {
  error: `role must be one of ${ROLE_NAMES.join(", ")}`,
});

// No password: the server makes a temporary one and returns it once.
// Fields like isActive, role_id or password are stripped.
const createUserSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Name is required")
    .max(100, "Name must not exceed 100 characters"),
  email: emailField,
  role: roleField,
});

const changeRoleSchema = z.object({
  role: roleField,
});

// Ready to pass to validate()
// (deactivate / activate / reset-password take only the :id)
const userRequests = {
  byId: { params: idParams() },
  create: { body: createUserSchema },
  changeRole: { params: idParams(), body: changeRoleSchema },
};

module.exports = {
  ROLE_NAMES,
  createUserSchema,
  changeRoleSchema,
  userRequests,
};
