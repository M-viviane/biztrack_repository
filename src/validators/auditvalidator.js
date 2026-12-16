const { z } = require("zod");
const { positiveInt, idParams } = require("./common");
const { AUDIT_ACTIONS, AUDIT_ENTITIES } = require("../services/auditService");

// Query of GET /api/audit-logs. Every value arrives as text; unknown
// filters, unknown actions/entities, bad ids and bad dates are a 400.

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

// from / to accept either a day ("2026-12-01", a whole Kigali day) or an
// exact instant with a time zone ("2026-12-01T08:30:00Z").
//   from -> Date (timestamp >= from)
//   to   -> { op: "lt", date: next day } for a day (the whole day counts),
//           { op: "lte", date } for an instant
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

const listAuditLogsSchema = z
  .strictObject(
    {
      actorId: positiveInt("actorId").optional(),
      action: z
        .enum(AUDIT_ACTIONS, {
          message: `action must be one of ${AUDIT_ACTIONS.join(", ")}`,
        })
        .optional(),
      entity: z
        .enum(AUDIT_ENTITIES, {
          message: `entity must be one of ${AUDIT_ENTITIES.join(", ")}`,
        })
        .optional(),
      entityId: positiveInt("entityId").optional(),
      from: dateBound("from", "from").optional(),
      to: dateBound("to", "to").optional(),
      page: positiveInt("page").default(1),
      pageSize: positiveInt("pageSize")
        .max(100, "pageSize must be at most 100")
        .default(20),
    },
    {
      error: (issue) =>
        issue.code === "unrecognized_keys"
          ? `Unknown filter(s): ${issue.keys.join(", ")}. Allowed: actorId, action, entity, entityId, from, to, page, pageSize`
          : undefined,
    },
  )
  .superRefine((query, ctx) => {
    // Ids repeat across tables (product 5, sale 5, ...), so an id alone
    // would mix records of different kinds.
    if (query.entityId !== undefined && query.entity === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["entityId"],
        message: "entityId needs entity (e.g. entity=PRODUCT&entityId=5)",
      });
    }

    if (query.from !== undefined && query.to !== undefined) {
      const inOrder =
        query.to.op === "lt"
          ? query.from < query.to.date
          : query.from <= query.to.date;
      if (!inOrder) {
        ctx.addIssue({
          code: "custom",
          path: ["to"],
          message: "to must not be before from",
        });
      }
    }
  });

// Ready to pass to validate()
const auditRequests = {
  list: { query: listAuditLogsSchema },
  byId: { params: idParams() },
};

module.exports = {
  listAuditLogsSchema,
  auditRequests,
};
