// Test helper: an in-memory stand-in for the users, roles and
// refresh_tokens tables, behaving like Prisma for the calls the auth and
// user code makes (where, select, include, { increment }, P2002, P2025).

const { getTenantScope } = require("../../src/config/tenantContext");
const { TEST_BUSINESS_ID } = require("./session");

const ROLES = [
  { id: 1, name: "ADMIN" },
  { id: 2, name: "MANAGER" },
  { id: 3, name: "STAFF" },
];

const matches = (row, where = {}) =>
  Object.entries(where).every(([key, value]) => row[key] === value);

const applyData = (row, data) => {
  for (const [key, value] of Object.entries(data)) {
    row[key] =
      value && typeof value === "object" && "increment" in value
        ? row[key] + value.increment
        : value;
  }
};

const prismaError = (code, message, meta) =>
  Object.assign(new Error(message), { code, meta });

const createFakeUserDb = () => {
  const state = {
    users: [],
    refreshTokens: [],
    roles: ROLES.map((r) => ({ ...r })),
    auditLogs: [],
  };

  const roleOf = (row) => state.roles.find((r) => r.id === row.role_id) ?? null;

  // Like Prisma's select / include for a user row.
  const shapeUser = (row, { select, include } = {}) => {
    const full = { ...row, roles: roleOf(row) };
    if (!select) return include?.roles ? full : { ...row };
    const out = {};
    for (const [key, wanted] of Object.entries(select)) {
      if (!wanted) continue;
      out[key] =
        key === "roles" && full.roles && wanted.select
          ? Object.fromEntries(
              Object.keys(wanted.select).map((k) => [k, full.roles[k]]),
            )
          : full[key];
    }
    return out;
  };

  const models = {
    user: {
      findUnique: async ({ where, select, include }) => {
        const row = state.users.find((u) => matches(u, where));
        return row ? shapeUser(row, { select, include }) : null;
      },
      findMany: async ({ select } = {}) =>
        state.users.map((u) => shapeUser(u, { select })),
      // Lists are paginated (src/utils/pagination.js): total = every user.
      count: async () => state.users.length,
      create: async ({ data, select, include }) => {
        if (state.users.some((u) => u.email === data.email)) {
          throw prismaError("P2002", "Unique constraint failed", {
            target: ["email"],
          });
        }
        // The real client's business-scope extension sets businessId from
        // the request; this fake stands in for client + extension.
        const row = {
          id: state.users.length + 1,
          isActive: true,
          tokenVersion: 0,
          mustChangePassword: false,
          businessId: getTenantScope()?.businessId ?? TEST_BUSINESS_ID,
          ...data,
        };
        state.users.push(row);
        return shapeUser(row, { select, include });
      },
      update: async ({ where, data, select }) => {
        const row = state.users.find((u) => matches(u, where));
        if (!row) throw prismaError("P2025", "Record to update not found");
        applyData(row, data);
        return shapeUser(row, { select });
      },
    },
    role: {
      findUnique: async ({ where }) =>
        state.roles.find((r) => matches(r, where)) ?? null,
    },
    refreshToken: {
      create: async ({ data }) => {
        const row = {
          id: state.refreshTokens.length + 1,
          revokedAt: null,
          ...data,
        };
        state.refreshTokens.push(row);
        return row;
      },
      findUnique: async ({ where, include, select }) => {
        const row = state.refreshTokens.find((t) => matches(t, where));
        if (!row) return null;
        if (select)
          return Object.fromEntries(
            Object.keys(select).map((k) => [k, row[k]]),
          );
        if (include?.user) {
          const user = state.users.find((u) => u.id === row.userId);
          return { ...row, user: shapeUser(user, include.user) };
        }
        return { ...row };
      },
      updateMany: async ({ where, data }) => {
        const rows = state.refreshTokens.filter((t) => matches(t, where));
        rows.forEach((row) => applyData(row, data));
        return { count: rows.length };
      },
    },
    // Audit rows written by the user changes (one per change).
    auditLog: {
      create: async ({ data }) => {
        const row = { id: state.auditLogs.length + 1, ...data };
        state.auditLogs.push(row);
        return row;
      },
    },
    // SELECT id FROM "users" WHERE id = $1 FOR UPDATE (recordLocks.lockUser).
    $queryRaw: async (_sql, id) =>
      state.users.some((u) => u.id === id) ? [{ id }] : [],
  };

  const prisma = { ...models, $transaction: async (fn) => fn(models) };

  return { prisma, state };
};

module.exports = { createFakeUserDb };
