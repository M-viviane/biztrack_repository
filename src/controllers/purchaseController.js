const purchaseService = require("../services/purchaseService");
const parseId = require("../utils/parseId");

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
  const purchase = await purchaseService.getPurchaseById(parseId(req.params.id));

  res.status(200).json({ data: purchase });
};

// UPDATE
const updatePurchase = async (req, res) => {
  const purchase = await purchaseService.updatePurchase(
    parseId(req.params.id),
    req.body
  );

  res.status(200).json({ data: purchase });
};

// DELETE
const deletePurchase = async (req, res) => {
  const purchase = await purchaseService.deletePurchase(parseId(req.params.id));

  res.status(200).json({ data: purchase });
};

module.exports = {
  createPurchase,
  getPurchases,
  getPurchaseById,
  updatePurchase,
  deletePurchase,
};
