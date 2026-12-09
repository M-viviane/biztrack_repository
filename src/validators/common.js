const { z } = require("zod");

// Largest value a PostgreSQL INTEGER column can hold. Ids above this
// would make Prisma throw instead of simply finding nothing.
const MAX_INT = 2147483647;

// A whole number > 0. Accepts "5" from URLs/forms and turns it into 5.
const positiveInt = (field) =>
  z.coerce
    .number({ message: `${field} must be a number` })
    .int(`${field} must be a whole number`)
    .positive(`${field} must be greater than 0`)
    .max(MAX_INT, `${field} is too large`);

// URL parameters are always strings. Only plain digits with no leading
// zero are accepted ("5" yes; "05", "1.5", "1e3", "0x10", " 7" no),
// then turned into a number.
const idParam = (name) =>
  z
    .string()
    .regex(/^[1-9]\d*$/, `${name} must be a positive integer`)
    .transform(Number)
    .pipe(z.number().max(MAX_INT, `${name} is too large`));

// URL parameter schema, e.g. idParams() for "/:id",
// idParams("productId") for "/product/:productId".
const idParams = (name = "id") => z.object({ [name]: idParam(name) });

// Why a sale/purchase is being voided or returned. Stored for the audit
// trail, so it must say something (3-500 characters after trimming).
const reasonField = (field = "reason") =>
  z
    .string({ message: `${field} is required` })
    .trim()
    .min(3, `${field} must be at least 3 characters`)
    .max(500, `${field} must be at most 500 characters`);

// Body of POST /:id/void on sales and purchases.
const voidSchema = z.object({
  reason: reasonField(),
});

module.exports = {
  MAX_INT,
  positiveInt,
  idParams,
  reasonField,
  voidSchema,
};
