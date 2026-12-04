const express = require("express");

const router = express.Router();

router.get("/", (req, res) => {
  res.status(200).json({
    data: { status: "OK", message: "BizTrack API is running" },
  });
});

module.exports = router;
