const purchaseService = require("../services/purchaseService");
const { AppError } = require("../utils/AppError");

// No try/catch: Express 5 sends thrown errors to the global error handler.

// CREATE
const createPurchase = async (req, res) => {
  const purchase = await purchaseService.createPurchase(req.body);

  res.status(201).json({ data: purchase });
};

// GET ALL
const getPurchases = async (req, res) => {
  const purchases = await purchaseService.getPurchases();

  res.status(200).json({ data: purchases });
};

// GET ONE
const getPurchaseById = async (req, res) => {
  const purchase = await purchaseService.getPurchaseById(req.params.id);

  res.status(200).json({ data: purchase });
};

// UPDATE
const updatePurchase = async (req, res) => {
  const purchase = await purchaseService.updatePurchase(
    req.params.id,
    req.body
  );

  res.status(200).json({ data: purchase });
};

// VOID (who voids is always the logged-in user)
const voidPurchase = async (req, res) => {
  const purchase = await purchaseService.voidPurchase({
    purchaseId: req.params.id,
    userId: req.user.id,
    reason: req.body.reason,
  });

  res.status(200).json({ data: purchase });
};

// DELETE no longer exists: purchases are voided, never removed.
const deletePurchaseNotAllowed = () => {
  throw new AppError(
    "Purchases cannot be deleted. Void it instead: POST /api/purchase/:id/void with a reason",
    405,
    "METHOD_NOT_ALLOWED"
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
