// Protection against common web attacks. Wired up in src/app.js.

const helmet = require("helmet");
const cors = require("cors");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");

const config = require("../config/security");
const { AppError } = require("../utils/AppError");

// Security headers (no sniffing, no framing, HSTS, no X-Powered-By, ...).
const securityHeaders = helmet();

// Only the configured websites may call the API from a browser.
// Requests with no Origin header (Postman, curl, server-to-server, health
// checks) are allowed: CORS is a browser rule, and those still need a token.
// A website that is not on the list gets no CORS headers, so the browser
// blocks it; we do not throw, which would turn into a 500.
const corsPolicy = cors({
  origin: (origin, callback) => {
    callback(null, !origin || config.CORS_ORIGINS.includes(origin));
  },
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
  allowedHeaders: ["Content-Type", "Authorization"],
  maxAge: 600, // browsers may cache the preflight for 10 minutes
});

// Answers in the app's usual error shape:
// { error: { code: "TOO_MANY_REQUESTS", message, details: null } }
const tooManyRequests = (message) => (req, res, next, options) => {
  next(new AppError(message, options.statusCode, "TOO_MANY_REQUESTS"));
};

// Every client IP gets its own budget for the whole API.
const apiRateLimit = rateLimit({
  windowMs: config.API_RATE_LIMIT_WINDOW_MS,
  limit: config.API_RATE_LIMIT_MAX,
  standardHeaders: "draft-8", // RateLimit and RateLimit-Policy headers
  legacyHeaders: false,
  // The hosting platform's health checks must never be refused.
  skip: (req) => req.path.startsWith("/api/healthroutes"),
  handler: tooManyRequests("Too many requests. Please try again later."),
});

// Login attempts are counted per IP + email, so guessing one account's
// password is slowed down without locking out other people on the same
// network. ipKeyGenerator groups IPv6 addresses by subnet, so an attacker
// cannot dodge the limit by rotating through their IPv6 block.
// Must run after express.json(), so the email in the body can be read.
const loginRateLimit = rateLimit({
  windowMs: config.LOGIN_RATE_LIMIT_WINDOW_MS,
  limit: config.LOGIN_RATE_LIMIT_MAX,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  keyGenerator: (req) => {
    const email =
      typeof req.body?.email === "string"
        ? req.body.email.trim().toLowerCase()
        : "";
    return `${ipKeyGenerator(req.ip)}|${email}`;
  },
  handler: tooManyRequests(
    "Too many login attempts. Please wait a minute and try again.",
  ),
});

module.exports = {
  securityHeaders,
  corsPolicy,
  apiRateLimit,
  loginRateLimit,
};
