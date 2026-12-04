const { z } = require("zod");

// Shared by login, the admin "create user" form and the seed script.
const emailField = z.string().trim().toLowerCase().email("Email is not valid");

// A password a person chooses (bcrypt only uses the first 72 bytes).
const newPasswordField = z
  .string()
  .min(8, "Password must be at least 8 characters")
  .max(72, "Password must not exceed 72 characters");

// There is no register schema: accounts are created by an admin
// (see src/validators/uservalidator.js).

const loginSchema = z.object({
  email: emailField,
  password: z.string().min(1, "Password is required"),
});

const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1, "Current password is required"),
    newPassword: newPasswordField,
  })
  .refine((body) => body.newPassword !== body.currentPassword, {
    path: ["newPassword"],
    message: "New password must be different from the current one",
  });

// Refresh tokens are 32 random bytes in base64url: exactly 43 characters.
const refreshTokenSchema = z.object({
  refreshToken: z
    .string({ error: "refreshToken is required" })
    .regex(/^[A-Za-z0-9_-]{43}$/, "refreshToken is not valid"),
});

// Ready to pass to validate()
const authRequests = {
  login: { body: loginSchema },
  changePassword: { body: changePasswordSchema },
  refresh: { body: refreshTokenSchema },
  logout: { body: refreshTokenSchema },
};

module.exports = {
  emailField,
  newPasswordField,
  loginSchema,
  changePasswordSchema,
  refreshTokenSchema,
  authRequests,
};
