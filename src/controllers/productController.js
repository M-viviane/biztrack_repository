const productService = require("../services/productService");
const { ForbiddenError, NotFoundError } = require("../utils/AppError");
const { actorFromRequest } = require("../services/auditService");

// No try/catch here: Express 5 forwards errors thrown in async handlers
// to the global error handler (src/middleware/errorHandler.js).
// Changes are audited as the logged-in user (actorFromRequest), never a
// user named in the body.

const productNotFound = () => new NotFoundError("Product not found");

// POST - Create product
const createProduct = async (req, res) => {
  const product = await productService.createProduct(
    req.body,
    actorFromRequest(req),
  );

  res.status(201).json({
    data: product,
  });
};

// GET - Get all products
// GET - List products (one page): { data, meta: { page, limit, total } }.
// Retired products (isActive=false) are listed for ADMIN only, as with
// GET /:id: other roles only ever see active products.
const getProducts = async (req, res) => {
  if (req.query.isActive === false && req.user.role !== "ADMIN") {
    throw new ForbiddenError("Only an ADMIN can list retired products");
  }

  res.status(200).json(await productService.getProducts(req.query));
};

// GET - Get one product
const getProductById = async (req, res) => {
  const id = req.params.id;

  // Admins can also see retired products (isActive: false),
  // so they can look one up before restoring it.
  const includeRetired = req.user && req.user.role === "ADMIN";

  const product = await productService.getProductById(id, { includeRetired });

  if (!product) {
    throw productNotFound();
  }

  res.status(200).json({ data: product });
};

// PUT - Update product
const updateProduct = async (req, res) => {
  const id = req.params.id;

  const product = await productService.updateProduct(
    id,
    req.body,
    actorFromRequest(req),
  );

  if (!product) {
    throw productNotFound();
  }

  res.status(200).json({ data: product });
};

// DELETE - Retire product (soft delete)
const deleteProduct = async (req, res) => {
  const id = req.params.id;

  const product = await productService.deleteProduct(
    id,
    actorFromRequest(req),
  );

  if (!product) {
    throw productNotFound();
  }

  res.status(200).json({ data: product });
};

// PATCH - Restore a retired product
const restoreProduct = async (req, res) => {
  const id = req.params.id;

  const product = await productService.restoreProduct(
    id,
    actorFromRequest(req),
  );

  if (!product) {
    throw productNotFound();
  }

  res.status(200).json({ data: product });
};

module.exports = {
  createProduct,
  getProducts,
  getProductById,
  updateProduct,
  deleteProduct,
  restoreProduct,
};
