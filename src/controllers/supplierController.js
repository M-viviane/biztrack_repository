const supplierService = require("../services/supplierService");

// No try/catch: Express 5 sends thrown errors to the global error handler.

const createSupplier = async (req, res) => {
  const supplier = await supplierService.createSupplier(req.body);

  res.status(201).json({ data: supplier });
};

const getSuppliers = async (req, res) => {
  // One page: { data, meta: { page, limit, total } }
  res.status(200).json(await supplierService.getSuppliers(req.query));
};

const getSupplierById = async (req, res) => {
  const supplier = await supplierService.getSupplierById(req.params.id);

  res.status(200).json({ data: supplier });
};

module.exports = {
  createSupplier,
  getSuppliers,
  getSupplierById,
};
