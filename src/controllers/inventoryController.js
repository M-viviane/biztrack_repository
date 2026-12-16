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
  // One page: { data, meta: { page, limit, total } }
  res.status(200).json(await inventoryService.getInventory(req.query));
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
  // One page: { data, meta: { page, limit, total } }
  res.status(200).json(await inventoryService.getMovements(req.query));
};

// GET MOVEMENTS BY PRODUCT
const getMovementsByProduct = async (req, res) => {
  const productId = req.params.productId;

  // One page: { data, meta: { page, limit, total } }
  res
    .status(200)
    .json(await inventoryService.getMovementsByProduct(productId, req.query));
};

module.exports = {
  stockIn,
  stockOut,
  getInventory,
  getInventoryByProduct,
  getMovements,
  getMovementsByProduct,
};
