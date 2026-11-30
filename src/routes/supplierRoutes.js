const express = require("express");
const router = express.Router();
const validate = require("../middleware/validator");
const { createSupplierSchema } = require("../validators/suppliervalidator");

const {
  createSupplier,
  getSuppliers,
  getSupplierById,
} = require("../controllers/supplierController");
const authMiddleware = require("../middleware/authMiddleware");
const roleMiddleware = require("../middleware/roleMiddleware");

router.post("/",
  authMiddleware,
  roleMiddleware("ADMIN","MANAGER"),
  validate(createSupplierSchema),
  createSupplier);
router.get("/", 
  authMiddleware,
  roleMiddleware("ADMIN","MANAGER","STAFF"),
  getSuppliers);
router.get("/:id",
  authMiddleware,
  roleMiddleware("ADMIN","MANAGER","STAFF"),
  getSupplierById);

module.exports = router;
