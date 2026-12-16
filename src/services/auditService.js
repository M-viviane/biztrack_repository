// Audit log: who changed what, and when (migration 20261212100000_audit_logs).
//
// Every business action that creates, changes, voids or deletes a product,
// user, sale, sale return, purchase, expense or stock level calls
// recordAudit() with the SAME transaction client (tx) that makes the change.
// So the change and its audit row are committed together, or not at all:
// if the audit row cannot be written, the whole action is rolled back.
//
// The actor always comes from the login (req.user.id via actorFromRequest),
// never from the request body. Snapshots never hold passwords, hashes or
// tokens: only the fields listed in the *Snapshot helpers below are kept,
// and SECRET_KEYS are removed from anything that reaches the log anyway.

const net = require("node:net");
const prisma = require("../config/prisma");
const requireUserId = require("../utils/requireUserId");
const { Decimal } = require("../utils/money");

const AUDIT_ACTIONS = ["CREATE", "UPDATE", "VOID", "DELETE"];
const AUDIT_ENTITIES = [
  "PRODUCT",
  "USER",
  "SALE",
  "SALE_RETURN",
  "PURCHASE",
  "EXPENSE",
  "INVENTORY",
];

// Never stored in a snapshot, at any depth.
const SECRET_KEYS = new Set([
  "password",
  "passwordHash",
  "password_hash",
  "temporaryPassword",
  "tokenVersion",
  "token_version",
  "token",
  "tokenHash",
  "token_hash",
  "accessToken",
  "refreshToken",
  "refreshTokens",
]);

// ---------------------------------------------------------------------------
// Who did it
// ---------------------------------------------------------------------------

// The IP as Express sees it. req.ip already follows the app's "trust proxy"
// setting (src/config/security.js: TRUST_PROXY, never "true"), so a client
// cannot fake it with its own X-Forwarded-For header. IPv4 addresses that
// arrive as IPv6 ("::ffff:10.0.0.5") are stored as plain IPv4. Anything that
// is not a valid IP is stored as null.
const normalizeIp = (ip) => {
  if (typeof ip !== "string") return null;
  const value = ip.startsWith("::ffff:") && net.isIPv4(ip.slice(7)) ? ip.slice(7) : ip;
  return net.isIP(value) ? value : null;
};

// The actor of a request: the logged-in user and their IP.
const actorFromRequest = (req) => ({
  id: req.user ? req.user.id : undefined,
  ip: normalizeIp(req.ip),
});

// ---------------------------------------------------------------------------
// Snapshots: plain JSON, money as "12.50", dates as ISO strings
// ---------------------------------------------------------------------------

const toAuditJson = (value) => {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (Decimal.isDecimal(value)) return value.toFixed(2);
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(toAuditJson);
  if (typeof value === "object") {
    const result = {};
    for (const [key, inner] of Object.entries(value)) {
      if (SECRET_KEYS.has(key)) continue;
      const converted = toAuditJson(inner);
      if (converted !== undefined) result[key] = converted;
    }
    return result;
  }
  return value;
};

// Only the listed fields that the record actually has.
const pick = (record, fields) => {
  const result = {};
  for (const field of fields) {
    if (record[field] !== undefined) result[field] = record[field];
  }
  return result;
};

const PRODUCT_FIELDS = [
  "id",
  "name",
  "sku",
  "category_id",
  "cost_price",
  "selling_price",
  "unit",
  "description",
  "isActive",
];

const EXPENSE_FIELDS = [
  "id",
  "title",
  "category",
  "description",
  "amount",
  "expenseDate",
];

const productSnapshot = (product) => pick(product, PRODUCT_FIELDS);

const expenseSnapshot = (expense) => pick(expense, EXPENSE_FIELDS);

// Public fields only (the role by name). Never the password or tokenVersion.
const userSnapshot = (user) => ({
  ...pick(user, ["id", "name", "email", "isActive", "mustChangePassword"]),
  ...(user.roles !== undefined && { role: user.roles ? user.roles.name : null }),
});

const VOID_FIELDS = ["status", "voided_by", "voided_at", "void_reason"];

// A sale's or purchase's status and void details (for VOID rows).
const voidSnapshot = (record) => pick(record, VOID_FIELDS);

const saleSnapshot = (sale) => ({
  ...pick(sale, ["id", "user_id", "total_amount", "sale_date", ...VOID_FIELDS]),
  ...(sale.sale_items && {
    items: sale.sale_items.map((line) =>
      pick(line, [
        "id",
        "product_id",
        "quantity",
        "unit_price",
        "total_price",
        "unit_cost",
        "returned_quantity",
      ]),
    ),
  }),
});

const purchaseSnapshot = (purchase) => ({
  ...pick(purchase, [
    "id",
    "supplier_id",
    "user_id",
    "total_amount",
    "purchase_date",
    ...VOID_FIELDS,
  ]),
  ...(purchase.purchase_items && {
    items: purchase.purchase_items.map((line) =>
      pick(line, ["id", "product_id", "quantity", "unit_cost", "total_cost"]),
    ),
  }),
});

const saleReturnSnapshot = (saleReturn) => ({
  ...pick(saleReturn, ["id", "sale_id", "user_id", "reason", "total_amount"]),
  ...(saleReturn.sale_return_items && {
    items: saleReturn.sale_return_items.map((line) =>
      pick(line, [
        "sale_item_id",
        "product_id",
        "quantity",
        "unit_price",
        "total_price",
      ]),
    ),
  }),
});

// For an UPDATE: only the fields whose value really changed, e.g.
//   { before: { selling_price: "10.00" }, after: { selling_price: "12.00" } }
// Values are compared as stored in the log (a Decimal 10 and "10.00" are
// the same price). Both are {} if nothing changed.
const changedFields = (before, after, fields) => {
  const oldValues = toAuditJson(pick(before, fields));
  const newValues = toAuditJson(pick(after, fields));
  const result = { before: {}, after: {} };

  for (const field of fields) {
    if (!(field in newValues)) continue;
    const oldValue = field in oldValues ? oldValues[field] : null;
    if (JSON.stringify(oldValue) !== JSON.stringify(newValues[field])) {
      result.before[field] = oldValue;
      result.after[field] = newValues[field];
    }
  }

  return result;
};

// True when changedFields() found at least one changed field. An update
// that changes nothing (same values sent again, an empty body, re-activating
// an active user) writes no audit row: there is nothing to record.
const hasChanges = (changes) => Object.keys(changes.after).length > 0;

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

// tx MUST be the transaction client of the change being logged, so the two
// are saved together. Throws (and so rolls the change back) if there is no
// logged-in actor, or if the row cannot be written.
const recordAudit = async (
  tx,
  { actor, action, entity, entityId, before = null, after = null },
) => {
  const actorId = requireUserId(actor && actor.id, "make a change");

  if (!AUDIT_ACTIONS.includes(action) || !AUDIT_ENTITIES.includes(entity)) {
    throw new Error(`Unknown audit action/entity: ${action} ${entity}`);
  }

  const data = {
    actor_id: actorId,
    action,
    entity,
    entity_id: Number(entityId),
    ip: normalizeIp(actor.ip),
  };
  // A missing snapshot is left out, so the column stays SQL NULL.
  if (before !== null && before !== undefined) data.before = toAuditJson(before);
  if (after !== null && after !== undefined) data.after = toAuditJson(after);

  return tx.auditLog.create({ data });
};

// ---------------------------------------------------------------------------
// Reading (GET /api/audit-logs, ADMIN only)
// ---------------------------------------------------------------------------

// filters are already checked by Zod (src/validators/auditvalidator.js):
// from is a Date, to is { op: "lt" | "lte", date }.
const getAuditLogs = async ({
  actorId,
  action,
  entity,
  entityId,
  from,
  to,
  page,
  pageSize,
}) => {
  const where = {};
  if (actorId !== undefined) where.actor_id = actorId;
  if (action !== undefined) where.action = action;
  if (entity !== undefined) where.entity = entity;
  if (entityId !== undefined) where.entity_id = entityId;
  if (from !== undefined || to !== undefined) {
    where.timestamp = {};
    if (from !== undefined) where.timestamp.gte = from;
    if (to !== undefined) where.timestamp[to.op] = to.date;
  }

  // Count and page read in one transaction, so they agree.
  const [total, logs] = await prisma.$transaction([
    prisma.auditLog.count({ where }),
    prisma.auditLog.findMany({
      where,
      include: {
        actor: {
          select: { id: true, name: true, email: true },
        },
      },
      // Newest first; id breaks ties between rows with the same timestamp.
      orderBy: [{ timestamp: "desc" }, { id: "desc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
  ]);

  return {
    logs,
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.ceil(total / pageSize),
    },
  };
};

module.exports = {
  AUDIT_ACTIONS,
  AUDIT_ENTITIES,
  normalizeIp,
  actorFromRequest,
  toAuditJson,
  productSnapshot,
  expenseSnapshot,
  userSnapshot,
  saleSnapshot,
  purchaseSnapshot,
  saleReturnSnapshot,
  voidSnapshot,
  changedFields,
  hasChanges,
  recordAudit,
  getAuditLogs,
};
