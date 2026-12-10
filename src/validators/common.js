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

// A money amount that fits DECIMAL(12,2): at most 10 digits before the
// point and at most 2 after it. Accepts 19.99 or "19.99" and outputs the
// string "19.99", so the value never goes through float arithmetic.
// Too many decimals is refused, not rounded: the amount must match the
// receipt exactly. See docs/adr/0001-money-as-decimal.md.
const MONEY_PATTERN = /^\d{1,10}(\.\d{1,2})?$/;

const money = (label, { positive = false } = {}) =>
  z
    .union([z.number(), z.string()], {
      message: `${label} must be a number`,
    })
    .transform((value) =>
      typeof value === "number" ? String(value) : value.trim(),
    )
    .superRefine((value, ctx) => {
      let message = null;

      if (value.startsWith("-")) {
        message = `${label} cannot be negative`;
      } else if (!MONEY_PATTERN.test(value)) {
        message = `${label} must be an amount with at most 2 decimal places and at most 10 digits before the point`;
      } else if (positive && /^[0.]+$/.test(value)) {
        message = `${label} must be greater than 0`;
      }

      if (message) {
        ctx.addIssue({ code: "custom", message });
      }
    });

// Why a sale/purchase is being voided or a sale returned. Stored for the
// audit trail: must say something (not blank after trimming), at most 500
// characters (the column is VARCHAR(500)). The trimmed text is stored.
const reasonField = (field = "reason") =>
  z
    .string({ message: `${field} is required` })
    .trim()
    .min(1, `${field} is required`)
    .max(500, `${field} must be at most 500 characters`);

// Body of POST /:id/void on sales and purchases. Who voids comes from the
// login token and when is set by the server, so anything else in the body
// (voided_by, status, ...) is stripped and never used.
const voidSchema = z.object({
  reason: reasonField(),
});

module.exports = {
  MAX_INT,
  positiveInt,
  idParams,
  money,
  MONEY_PATTERN,
  reasonField,
  voidSchema,
};
