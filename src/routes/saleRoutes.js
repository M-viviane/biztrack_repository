const express = require("express");

const router = express.Router();
const validate = require("../middleware/validator");
const { createSaleSchema } = require("../validators/salevalidator");

const saleController = require("../controllers/saleController");
const authMiddleware = require("../middleware/authMiddleware");
const roleMiddleware = require("../middleware/roleMiddleware");
router.post("/",
    authMiddleware,
    roleMiddleware("ADMIN","MANAGER","STAFF"),
    validate(createSaleSchema),
    saleController.createSale);
router.get("/",
    authMiddleware,
    roleMiddleware("ADMIN","MANAGER","STAFF"),
    saleController.getSales);
router.get("/:id", 
    authMiddleware,
    roleMiddleware("ADMIN","MANAGER","STAFF"),
    saleController.getSaleById);



module.exports = router;