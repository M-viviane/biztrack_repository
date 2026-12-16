const saleService = require("../services/saleService");
const { AppError } = require("../utils/AppError");

// No try/catch: Express 5 sends thrown errors to the global error handler.

const createSale = async (req, res) => {
  // The seller is always the logged-in user (set by authMiddleware).
  // Any userId sent in the request body is ignored.
  const sale = await saleService.createSale({
    userId: req.user.id,
    items: req.body.items,
    // For the audit log (req.ip follows the app's trust proxy setting).
    ip: req.ip,
  });

  res.status(201).json({
    data: sale,
  });
};

// Who voids or records a return is always the logged-in user; any user id,
// status or price in the body is stripped by Zod.
const voidSale = async (req, res) => {
  const sale = await saleService.voidSale({
    saleId: req.params.id,
    userId: req.user.id,
    reason: req.body.reason,
    ip: req.ip,
  });

  res.status(200).json({ data: sale });
};

const createSaleReturn = async (req, res) => {
  const saleReturn = await saleService.createSaleReturn({
    saleId: req.params.id,
    userId: req.user.id,
    reason: req.body.reason,
    items: req.body.items,
    ip: req.ip,
  });

  res.status(201).json({ data: saleReturn });
};

// Sales are never deleted: they are voided.
const deleteSaleNotAllowed = () => {
  throw new AppError(
    "Sales cannot be deleted. Void it instead: POST /api/sales/:id/void with a reason",
    405,
    "METHOD_NOT_ALLOWED",
  );
};

const getSales = async (req, res) => {
  // One page: { data, meta: { page, limit, total } }
  res.status(200).json(await saleService.getSales(req.query));
};

const getSaleById = async (req, res) => {
  const sale = await saleService.getSaleById(req.params.id);

  res.status(200).json({ data: sale });
};

module.exports = {
  createSale,
  voidSale,
  createSaleReturn,
  deleteSaleNotAllowed,
  getSales,
  getSaleById,
};
