// Security settings, read from the environment once at startup and checked
// with Zod. A bad value stops the app instead of silently weakening it.
//
// CORS_ORIGINS uses the same name and format as src/config/env.js on the
// feat/bt-006-env-config branch, so the two can be merged later.

require("dotenv").config({ quiet: true });

const { z } = require("zod");

// Turns TRUST_PROXY into what Express expects for app.set("trust proxy"):
//   "false" / "0" / unset -> false  (direct connections, e.g. local dev)
//   "1", "2", ...         -> number of proxies in front of the app
//   "loopback, 10.0.0.0/8" -> only trust these addresses
// "true" is refused: it trusts ANY X-Forwarded-For header, so anyone could
// fake their IP and get around the rate limits.
const trustProxy = z
  .string()
  .trim()
  .default("false")
  .refine((value) => value.toLowerCase() !== "true", {
    message:
      "TRUST_PROXY=true lets clients fake their IP; use the number of proxies (e.g. 1) instead",
  })
  .transform((value) => {
    if (value === "" || value.toLowerCase() === "false") return false;
    if (/^\d+$/.test(value)) return Number(value);
    return value;
  });

const positiveInt = (fallback) =>
  z.coerce.number().int().positive().default(fallback);

const schema = z
  .object({
    NODE_ENV: z.string().default("development"),

    // Comma-separated websites allowed to call the API from a browser,
    // e.g. "https://app.example.com,https://admin.example.com".
    CORS_ORIGINS: z
      .string()
      .default("")
      .transform((value) =>
        value
          .split(",")
          .map((origin) => origin.trim().replace(/\/+$/, "")) // no trailing slash
          .filter(Boolean),
      )
      .pipe(
        z.array(
          z.url({
            message:
              "each CORS_ORIGINS entry must be a full URL, e.g. https://app.example.com",
          }),
        ),
      ),

    TRUST_PROXY: trustProxy,

    // Login: max attempts per IP + email in the window.
    LOGIN_RATE_LIMIT_MAX: positiveInt(5),
    LOGIN_RATE_LIMIT_WINDOW_MS: positiveInt(60 * 1000), // 1 minute

    // Whole API: max requests per IP in the window.
    API_RATE_LIMIT_MAX: positiveInt(300),
    API_RATE_LIMIT_WINDOW_MS: positiveInt(15 * 60 * 1000), // 15 minutes

    // How long a refresh token stays valid if it is not used (days).
    // Each refresh gives a new token with a fresh lifetime.
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  })
  .refine(
    (config) =>
      config.NODE_ENV !== "production" || config.CORS_ORIGINS.length > 0,
    {
      path: ["CORS_ORIGINS"],
      message: "CORS_ORIGINS is required in production",
    },
  );

// Exported so tests can check other values without reloading the module.
const loadSecurityConfig = (env = process.env) => {
  const result = schema.safeParse(env);

  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid security configuration:\n${problems}`);
  }

  return result.data;
};

module.exports = loadSecurityConfig();
module.exports.loadSecurityConfig = loadSecurityConfig;
