const supplierService = require("../services/supplierService");
const parseId = require("../utils/parseId");

// No try/catch: Express 5 sends thrown errors to the global error handler.

const createSupplier = async (req, res) => {
  const supplier = await supplierService.createSupplier(req.body);

  res.status(201).json({ data: supplier });
};

const getSuppliers = async (req, res) => {
  const suppliers = await supplierService.getSuppliers();

  res.status(200).json({ data: suppliers });
};

const getSupplierById = async (req, res) => {
  const supplier = await supplierService.getSupplierById(parseId(req.params.id));

  res.status(200).json({ data: supplier });
};

module.exports = {
  createSupplier,
  getSuppliers,
  getSupplierById,
};
