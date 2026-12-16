const inventoryService = require("../services/inventoryService");

// No try/catch: Express 5 sends thrown errors to the global error handler.
// Database work lives in inventoryService, not here.

// STOCK IN
const stockIn = async (req, res) => {
  const { productId, quantity, reference } = req.body;
  // Who moved the stock is the logged-in user, never a value from the body.
  const userId = req.user.id;

  const result = await inventoryService.stockIn({
    productId,
    quantity,
    reference,
    userId,
    // For the audit log (req.ip follows the app's trust proxy setting).
    ip: req.ip,
  });

  res.status(201).json({
    data: result,
  });
};

// STOCK OUT
const stockOut = async (req, res) => {
  const { productId, quantity, reference } = req.body;
  // Who moved the stock is the logged-in user, never a value from the body.
  const userId = req.user.id;

  const result = await inventoryService.stockOut({
    productId,
    quantity,
    reference,
    userId,
    // For the audit log (req.ip follows the app's trust proxy setting).
    ip: req.ip,
  });

  res.status(200).json({ data: result });
};

// GET CURRENT INVENTORY
const getInventory = async (req, res) => {
  const inventory = await inventoryService.getInventory();

  res.status(200).json({
    data: inventory,
  });
};

// GET INVENTORY BY PRODUCT
const getInventoryByProduct = async (req, res) => {
  const productId = req.params.productId;

  const inventory = await inventoryService.getInventoryByProduct(productId);

  res.status(200).json({
    data: inventory,
  });
};

// GET ALL MOVEMENTS
const getMovements = async (req, res) => {
  const movements = await inventoryService.getMovements();

  res.status(200).json({
    data: movements,
  });
};

// GET MOVEMENTS BY PRODUCT
const getMovementsByProduct = async (req, res) => {
  const productId = req.params.productId;

  const movements = await inventoryService.getMovementsByProduct(productId);

  res.status(200).json({
    data: movements,
  });
};

module.exports = {
  stockIn,
  stockOut,
  getInventory,
  getInventoryByProduct,
  getMovements,
  getMovementsByProduct,
};
