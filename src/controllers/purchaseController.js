const purchaseService = require("../services/purchaseService");
const { AppError } = require("../utils/AppError");
const { actorFromRequest } = require("../services/auditService");

// No try/catch: Express 5 sends thrown errors to the global error handler.

// CREATE
// The buyer is always the logged-in user (set by authMiddleware).
// Any userId sent in the request body is ignored (Zod strips it).
const createPurchase = async (req, res) => {
  const purchase = await purchaseService.createPurchase({
    supplierId: req.body.supplierId,
    items: req.body.items,
    userId: req.user.id,
    // For the audit log (req.ip follows the app's trust proxy setting).
    ip: req.ip,
  });

  res.status(201).json({ data: purchase });
};

// GET ALL
const getPurchases = async (req, res) => {
  // One page: { data, meta: { page, limit, total } }
  res.status(200).json(await purchaseService.getPurchases(req.query));
};

// GET ONE
const getPurchaseById = async (req, res) => {
  const purchase = await purchaseService.getPurchaseById(req.params.id);

  res.status(200).json({ data: purchase });
};

// UPDATE
// Only the supplier can change; who recorded the purchase never changes.
const updatePurchase = async (req, res) => {
  const purchase = await purchaseService.updatePurchase(
    req.params.id,
    { supplierId: req.body.supplierId },
    actorFromRequest(req),
  );

  res.status(200).json({ data: purchase });
};

// VOID (who voids is always the logged-in user)
const voidPurchase = async (req, res) => {
  const purchase = await purchaseService.voidPurchase({
    purchaseId: req.params.id,
    userId: req.user.id,
    reason: req.body.reason,
    ip: req.ip,
  });

  res.status(200).json({ data: purchase });
};

// DELETE no longer exists: purchases are voided, never removed.
const deletePurchaseNotAllowed = () => {
  throw new AppError(
    "Purchases cannot be deleted. Void it instead: POST /api/purchase/:id/void with a reason",
    405,
    "METHOD_NOT_ALLOWED",
  );
};

module.exports = {
  createPurchase,
  getPurchases,
  getPurchaseById,
  updatePurchase,
  voidPurchase,
  deletePurchaseNotAllowed,
};
