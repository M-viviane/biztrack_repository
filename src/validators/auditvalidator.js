const { z } = require("zod");
const { positiveInt, idParams } = require("./common");
const { dateBound } = require("./listQuery");
const { AUDIT_ACTIONS, AUDIT_ENTITIES } = require("../services/auditService");

// Query of GET /api/audit-logs. Every value arrives as text; unknown
// filters, unknown actions/entities, bad ids and bad dates are a 400.

// from / to: a Kigali day (YYYY-MM-DD) or a date-time with a time zone
// (shared with the other lists: src/validators/listQuery.js).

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
