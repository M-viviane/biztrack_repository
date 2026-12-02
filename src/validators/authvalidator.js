const { z } = require("zod");

// No role field: new users always get STAFF (unknown fields are stripped).
const registerSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Name is required")
    .max(100, "Name must not exceed 100 characters"),
  email: z.string().trim().toLowerCase().email("Email is not valid"),
  password: z
    .string()
    .min(8, "Password must be at least 8 characters")
    .max(72, "Password must not exceed 72 characters"), // bcrypt limit
});

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email("Email is not valid"),
  password: z.string().min(1, "Password is required"),
});

// Refresh tokens are 32 random bytes in base64url: exactly 43 characters.
const refreshTokenSchema = z.object({
  refreshToken: z
    .string({ error: "refreshToken is required" })
    .regex(/^[A-Za-z0-9_-]{43}$/, "refreshToken is not valid"),
});

// Ready to pass to validate()
const authRequests = {
  register: { body: registerSchema },
  login: { body: loginSchema },
  refresh: { body: refreshTokenSchema },
  logout: { body: refreshTokenSchema },
};

module.exports = {
  registerSchema,
  loginSchema,
  refreshTokenSchema,
  authRequests,
};
