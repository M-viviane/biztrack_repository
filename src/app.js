const express = require("express");

const securityConfig = require("./config/security");
const {
  securityHeaders,
  corsPolicy,
  apiRateLimit,
} = require("./middleware/security");

const { moneyJsonReplacer } = require("./utils/money");

const app = express();

// Every money value (Prisma Decimal) in a JSON response is sent as a
// string with exactly 2 decimals, e.g. "1500.00". See
// docs/adr/0001-money-as-decimal.md.
app.set("json replacer", moneyJsonReplacer);

// ========================================
// GLOBAL MIDDLEWARE (order matters)
// ========================================

// Behind a hosting proxy/load balancer, read the real client IP from
// X-Forwarded-For (only from the configured number of proxies).
// Needed so rate limits apply per client, not per proxy.
app.set("trust proxy", securityConfig.TRUST_PROXY);

// Security headers and CORS first, so even error responses carry them.
app.use(securityHeaders);
app.use(corsPolicy);

// Rate limit before parsing the body, so blocked clients cost us little.
app.use(apiRateLimit);

// Bodies over 100kb are refused with 413 before any code reads them.
app.use(express.json({ limit: "100kb" }));

// ========================================
// ROUTES
// ========================================

const productRoutes = require("./routes/productRoutes");
const inventoryRoutes = require("./routes/inventoryRoutes");
const categoryRoutes = require("./routes/categoryRoutes");
const healthRoutes = require("./routes/healthRoutes");
const purchaseRoutes = require("./routes/purchaseRoutes");
const saleRoutes = require("./routes/saleRoutes");
const expenseRoutes = require("./routes/expenseRoutes");
const reportRoutes = require("./routes/reportRoutes");
const dashboardRoutes = require("./routes/dashboardRoutes");
const authRoutes = require("./routes/authRoutes");
const supplierRoutes = require("./routes/supplierRoutes");
const userRoutes = require("./routes/userRoutes");
const auditRoutes = require("./routes/auditRoutes");

// ========================================
// AUTHENTICATION & AUTHORIZATION
// ========================================

const authMiddleware = require("./middleware/authMiddleware");
const roleMiddleware = require("./middleware/roleMiddleware");

// ========================================
// TASK 40 — ADMIN TEST ROUTE
// ========================================

app.get(
  "/api/admin-test",
  authMiddleware,
  roleMiddleware("ADMIN"),
  (req, res) => {
    res.json({
      message: "Welcome Admin! You have access.",
    });
  },
);

// ========================================
// TASK 41 — MANAGER TEST ROUTE
// ========================================

app.get(
  "/api/manager-test",
  authMiddleware,
  roleMiddleware("MANAGER"),
  (req, res) => {
    res.json({
      message: "Welcome Manager! You have access.",
    });
  },
);
// ========================================
// TASK 42 — STAFF TEST ROUTE
// ========================================

app.get(
  "/api/staff-test",
  authMiddleware,
  roleMiddleware("STAFF"),
  (req, res) => {
    res.json({
      message: "Welcome Staff! You have access.",
    });
  },
);

// =============================================
// PRODUCT ROUTES
// =============================================

app.use("/api/products", productRoutes);

// ==============================================
// INVENTORY ROUTES
// ==============================================

app.use("/api/inventory", inventoryRoutes);
//===============================================
//supplier routes
//===============================================

app.use("/api/suppliers", supplierRoutes);

// ========================================
// CATEGORY ROUTES
// ========================================

app.use("/api/category", categoryRoutes);

// ========================================
// HEALTH ROUTES
// ========================================

app.use("/api/healthroutes", healthRoutes);

// ========================================
// PURCHASE ROUTES
// ========================================

app.use("/api/purchase", purchaseRoutes);
//======================================
//user Routes
//=======================================

app.use("/api/users", userRoutes);

// ========================================
// SALE ROUTES
// ========================================

app.use("/api/sales", saleRoutes);

// ========================================
// EXPENSE ROUTES
// ========================================

app.use("/api/expenses", expenseRoutes);

// ========================================
// REPORT ROUTES
// ========================================

app.use("/api/reports", reportRoutes);

// ========================================
// DASHBOARD ROUTES
// ========================================

app.use("/api/dashboard", dashboardRoutes);

// ========================================
// AUTHENTICATION ROUTES
// ========================================

app.use("/api/auth", authRoutes);

// ========================================
// AUDIT LOG ROUTES (ADMIN, read-only)
// ========================================

app.use("/api/audit-logs", auditRoutes);

// ========================================
// ERROR HANDLING (must stay last)
// ========================================

const { errorHandler, notFoundHandler } = require("./middleware/errorHandler");

app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
