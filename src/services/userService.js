const prisma = require("../config/prisma");
const { paginate } = require("../utils/pagination");
const { AppError, ConflictError, NotFoundError } = require("../utils/AppError");
const {
  generateTemporaryPassword,
  hashPassword,
} = require("../utils/password");
const { revokeAllForUser } = require("./sessionService");
const requireUserId = require("../utils/requireUserId");
const { lockUser } = require("./recordLocks");
const {
  changedFields,
  hasChanges,
  recordAudit,
  userSnapshot,
} = require("./auditService");

// Every change below is written together with its USER audit row, in one
// transaction. actor = { id, ip } of the logged-in admin
// (auditService.actorFromRequest). The audit row only ever holds public
// fields (name, email, role, isActive, mustChangePassword): never the
// password, its hash, a temporary password or tokenVersion.

// User management is ADMIN-only (see src/routes/userRoutes.js).
// This replaces the old /api/admin/users endpoint.

// What the API shows about a user (never the password or tokenVersion).
const PUBLIC_USER_SELECT = {
  id: true,
  name: true,
  email: true,
  role_id: true,
  isActive: true,
  mustChangePassword: true,
  created_at: true,
  updated_at: true,
  roles: {
    select: {
      id: true,
      name: true,
      description: true,
    },
  },
};

// Prisma P2025 (no row to update) -> 404 with a clear message.
const updateUser = async (db, id, data) => {
  try {
    return await db.user.update({
      where: { id },
      data,
      select: PUBLIC_USER_SELECT,
    });
  } catch (error) {
    if (error.code === "P2025") throw new NotFoundError("User not found");
    throw error;
  }
};

// Locks the user, applies the change and records which public fields
// changed. extra(tx) runs after the update (e.g. revoking sessions);
// addAfter is merged into the audit row's "after".
// No row when nothing changed (same role, activating an active user), unless
// addAfter is given: a password reset is always recorded, even when
// mustChangePassword was already true.
// alreadyDone(before): if true, the user is already in the target state, so
// nothing at all is written (no update, no extra, no audit row) and the
// user is returned as stored. It is checked after the lock, so of two
// requests at the same time only the first one makes the change.
const changeUser = async (
  id,
  data,
  actor,
  { fields, addAfter, extra, alreadyDone },
) =>
  prisma.$transaction(async (tx) => {
    await lockUser(tx, id);
    const before = await tx.user.findUnique({
      where: { id },
      select: PUBLIC_USER_SELECT,
    });

    if (alreadyDone && alreadyDone(before)) {
      return before;
    }

    const user = await updateUser(tx, id, data);
    if (extra) await extra(tx);

    const changes = changedFields(
      userSnapshot(before),
      userSnapshot(user),
      fields,
    );
    if (hasChanges(changes) || addAfter) {
      await recordAudit(tx, {
        actor,
        action: "UPDATE",
        entity: "USER",
        entityId: id,
        before: changes.before,
        after: { ...changes.after, ...addAfter },
      });
    }

    return user;
  });

// roles.name is UNIQUE in the database.
const findRole = async (name) => {
  const role = await prisma.role.findUnique({ where: { name } });
  if (!role) {
    throw new AppError(
      `Role ${name} is not set up. Run npm run db:seed.`,
      500,
      "INTERNAL_ERROR",
    );
  }
  return role;
};

// ======================================
// LIST AND READ
// ======================================
// One page; query is checked by Zod (listUsersSchema).
const getAllUsers = async ({ page, limit, sort, order }) =>
  paginate("user", { select: PUBLIC_USER_SELECT, page, limit, sort, order });

// id is already a positive integer (checked by Zod in the route).
const getUserById = async (id) => {
  const user = await prisma.user.findUnique({
    where: {
      id,
    },
    select: PUBLIC_USER_SELECT,
  });

  return user;
};

// ======================================
// CREATE A USER
// ======================================

// The server makes a temporary password and returns it ONCE, for the admin
// to hand over. The user must replace it at first login.
// A duplicate email is a 409 (Prisma P2002, see errorHandler).
const createUser = async ({ name, email, role }, actor) => {
  requireUserId(actor && actor.id, "create a user");
  const { id: roleId } = await findRole(role);
  const temporaryPassword = generateTemporaryPassword();
  const password = await hashPassword(temporaryPassword);

  const user = await prisma.$transaction(async (tx) => {
    const created = await tx.user.create({
      data: {
        name,
        email: String(email).trim().toLowerCase(),
        password,
        role_id: roleId,
        mustChangePassword: true,
      },
      select: PUBLIC_USER_SELECT,
    });

    await recordAudit(tx, {
      actor,
      action: "CREATE",
      entity: "USER",
      entityId: created.id,
      after: userSnapshot(created),
    });

    return created;
  });

  return { user, temporaryPassword };
};

// ======================================
// CHANGE A ROLE
// ======================================

// Applies on the user's next request (the role is read from the database
// on every request). An admin cannot change their own role, so there is
// always at least one admin: the one making changes.
const changeRole = async (id, role, actor) => {
  const actingUserId = requireUserId(actor && actor.id, "change a role");
  if (id === actingUserId) {
    throw new ConflictError("You cannot change your own role");
  }

  const { id: roleId } = await findRole(role);
  return changeUser(id, { role_id: roleId }, actor, { fields: ["role"] });
};

// ======================================
// REVOKE / RESTORE ACCESS
// ======================================

// Deactivating takes effect at once, in one transaction:
//  - isActive = false        -> login and refresh are refused
//  - tokenVersion + 1        -> every access token already issued is refused
//  - refresh tokens revoked  -> no new access tokens can be obtained
//  - one USER audit row        { isActive: true } -> { isActive: false }
// A user who is already inactive is returned as is (200): their access was
// cut off when they were deactivated, so nothing is written again.
const deactivateUser = async (id, actor) => {
  const actingUserId = requireUserId(actor && actor.id, "deactivate a user");
  if (id === actingUserId) {
    throw new ConflictError("You cannot deactivate your own account");
  }

  return changeUser(
    id,
    { isActive: false, tokenVersion: { increment: 1 } },
    actor,
    {
      fields: ["isActive"],
      extra: (tx) => revokeAllForUser(tx, id),
      alreadyDone: (before) => !before.isActive,
    },
  );
};

// Lets the person log in again. Old tokens stay invalid: they must log in.
const activateUser = async (id, actor) => {
  requireUserId(actor && actor.id, "activate a user");
  return changeUser(id, { isActive: true }, actor, { fields: ["isActive"] });
};

// ======================================
// FORCE A PASSWORD RESET
// ======================================

// Replaces the password with a new temporary one (returned ONCE), logs the
// user out everywhere, and makes them choose a new password at next login.
// Admins change their own password with POST /api/auth/change-password.
// The audit row says that a reset happened (passwordReset: true), never
// what the new password is.
const resetPassword = async (id, actor) => {
  const actingUserId = requireUserId(actor && actor.id, "reset a password");
  if (id === actingUserId) {
    throw new ConflictError(
      "Use POST /api/auth/change-password to change your own password",
    );
  }

  const temporaryPassword = generateTemporaryPassword();
  const password = await hashPassword(temporaryPassword);

  const user = await changeUser(
    id,
    { password, mustChangePassword: true, tokenVersion: { increment: 1 } },
    actor,
    {
      fields: ["mustChangePassword"],
      addAfter: { passwordReset: true },
      extra: (tx) => revokeAllForUser(tx, id),
    },
  );

  return { user, temporaryPassword };
};

// ======================================
// EXPORT FUNCTIONS
// ======================================
module.exports = {
  getAllUsers,
  getUserById,
  createUser,
  changeRole,
  deactivateUser,
  activateUser,
  resetPassword,
};
