const purchaseService = require("../services/purchaseService");

// No try/catch: Express 5 sends thrown errors to the global error handler.

// CREATE
// The buyer is always the logged-in user (set by authMiddleware).
// Any userId sent in the request body is ignored (Zod strips it).
const createPurchase = async (req, res) => {
  const purchase = await purchaseService.createPurchase({
    supplierId: req.body.supplierId,
    items: req.body.items,
    userId: req.user.id,
  });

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
// Only the supplier can change; who recorded the purchase never changes.
const updatePurchase = async (req, res) => {
  const purchase = await purchaseService.updatePurchase(req.params.id, {
    supplierId: req.body.supplierId,
  });

  res.status(200).json({ data: purchase });
};

// DELETE
const deletePurchase = async (req, res) => {
  const purchase = await purchaseService.deletePurchase(req.params.id);

  res.status(200).json({ data: purchase });
};

module.exports = {
  createPurchase,
  getPurchases,
  getPurchaseById,
  updatePurchase,
  deletePurchase,
};
