const { z } = require("zod");
const { positiveInt } = require("./common");

// Query parameters shared by every list endpoint:
//
//   ?page=2&limit=50&sort=sale_date&order=desc&startDate=2026-12-01&endDate=2026-12-31
//
// - page:  1, 2, ... (default 1)
// - limit: rows per page, 1-100 (default 20)
// - sort:  one field from a fixed list per endpoint (never passed through
//          as text: an unknown field is a 400, so nothing unsafe can reach
//          the database)
// - order: asc | desc
// - startDate / endDate (only where the list has a date): a Kigali day
//   (YYYY-MM-DD, the whole day) or an exact date-time with a time zone.
// Any other parameter is a 400, so a typo is never silently ignored.

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
// Keeps (page - 1) * limit far inside what the database accepts as OFFSET.
const MAX_PAGE = 1_000_000;
const ORDERS = ["asc", "desc"];

// Business days are Kigali days, as in the reports. Kigali is UTC+2 all
// year (no daylight saving), so a day starts at 00:00 +02:00.
const KIGALI_OFFSET = "+02:00";
const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATE_TIME = z.iso.datetime({ offset: true });
const KIGALI_DAY = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Africa/Kigali",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

// A start or end bound. Accepts a day ("2026-12-01", a whole Kigali day) or
// an exact instant with a time zone ("2026-12-01T08:30:00Z").
//   edge "from" -> Date                     (date >= from)
//   edge "to"   -> { op: "lt", date }  for a day: the whole day counts
//                  { op: "lte", date } for an instant
const dateBound = (field, edge) =>
  z
    .string({ message: `${field} must be a date` })
    .trim()
    .transform((value, ctx) => {
      if (DATE_ONLY.test(value)) {
        const start = new Date(`${value}T00:00:00${KIGALI_OFFSET}`);
        // Refuses impossible days such as 2026-02-30.
        if (Number.isNaN(start.getTime()) || KIGALI_DAY.format(start) !== value) {
          ctx.addIssue({ code: "custom", message: `${field} is not a real date` });
          return z.NEVER;
        }
        return edge === "from"
          ? start
          : { op: "lt", date: new Date(start.getTime() + DAY_MS) };
      }

      if (!ISO_DATE_TIME.safeParse(value).success) {
        ctx.addIssue({
          code: "custom",
          message: `${field} must be a day (YYYY-MM-DD) or a date-time with a time zone (e.g. 2026-12-01T08:30:00Z)`,
        });
        return z.NEVER;
      }

      const date = new Date(value);
      return edge === "from" ? date : { op: "lte", date };
    });

// Adds an issue at `toField` when the end bound is before the start bound.
const checkDateOrder = (from, to, ctx, toField) => {
  if (from === undefined || to === undefined) return;
  const inOrder = to.op === "lt" ? from < to.date : from <= to.date;
  if (!inOrder) {
    ctx.addIssue({
      code: "custom",
      path: [toField],
      message: `${toField} must not be before the start date`,
    });
  }
};

// The Prisma filter for a date column, or undefined when no bound is given.
const dateRangeFilter = (from, to) => {
  if (from === undefined && to === undefined) return undefined;
  const range = {};
  if (from !== undefined) range.gte = from;
  if (to !== undefined) range[to.op] = to.date;
  return range;
};

// Builds the query schema of one list endpoint.
//   sortFields:  the fields that may be sorted by (response field names)
//   defaultSort, defaultOrder: today's order, so a client that sends
//                nothing gets the same order as before
//   dateRange:   true when the list has startDate / endDate
//   filters:     extra Zod fields (e.g. search, categoryId)
const listQuery = ({
  sortFields,
  defaultSort,
  defaultOrder,
  dateRange = false,
  filters = {},
}) => {
  const shape = {
    page: positiveInt("page")
      .max(MAX_PAGE, `page must be at most ${MAX_PAGE}`)
      .default(1),
    limit: positiveInt("limit")
      .max(MAX_LIMIT, `limit must be at most ${MAX_LIMIT}`)
      .default(DEFAULT_LIMIT),
    sort: z
      .enum(sortFields, {
        message: `sort must be one of ${sortFields.join(", ")}`,
      })
      .default(defaultSort),
    order: z
      .enum(ORDERS, { message: "order must be asc or desc" })
      .default(defaultOrder),
    ...filters,
  };
  if (dateRange) {
    shape.startDate = dateBound("startDate", "from").optional();
    shape.endDate = dateBound("endDate", "to").optional();
  }
  const allowed = Object.keys(shape);

  return z
    .strictObject(shape, {
      error: (issue) =>
        issue.code === "unrecognized_keys"
          ? `Unknown query parameter(s): ${issue.keys.join(", ")}. Allowed: ${allowed.join(", ")}`
          : undefined,
    })
    .superRefine((query, ctx) => {
      if (dateRange) checkDateOrder(query.startDate, query.endDate, ctx, "endDate");
    });
};

// "true" / "false" from a URL. Anything else is a 400.
const booleanParam = (field) =>
  z
    .enum(["true", "false"], { message: `${field} must be true or false` })
    .transform((value) => value === "true");

module.exports = {
  DEFAULT_LIMIT,
  MAX_LIMIT,
  MAX_PAGE,
  dateBound,
  checkDateOrder,
  dateRangeFilter,
  listQuery,
  booleanParam,
};
