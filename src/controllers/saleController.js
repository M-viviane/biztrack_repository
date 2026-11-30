const saleService = require("../services/saleService");
const parseId = require("../utils/parseId");

// No try/catch: Express 5 sends thrown errors to the global error handler.

const createSale = async (req, res) => {
  // The seller is always the logged-in user (set by authMiddleware).
  // Any userId sent in the request body is ignored.
  const sale = await saleService.createSale({
    userId: req.user.id,
    items: req.body.items,
  });

  res.status(201).json({
     data: sale 
    });
};

const getSales = async (req, res) => {
  const sales = await saleService.getSales();

  res.status(200).json({
     data: sales 
    });
};

const getSaleById = async (req, res) => {
  const sale = await saleService.getSaleById(parseId(req.params.id));

  res.status(200).json({ data: sale });
};

module.exports = {
  createSale,
  getSales,
  getSaleById,
};
