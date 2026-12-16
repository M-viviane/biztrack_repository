// Which business the current request belongs to.
//
// The business id lives in an AsyncLocalStorage store that is created for
// each request (by authMiddleware) and follows that request through every
// await, callback and Prisma transaction. There is no global "current
// business" variable, so two requests running at the same time can never
// see each other's business. Decisions: docs/adr/0005-business-data-isolation.md
//
//   runWithBusiness(id, fn)   - run fn for one business (normal requests)
//   runAsSystem(reason, fn)   - run fn with NO business scoping. Only for
//                               work that happens before a business is
//                               known (login, loading the session user) or
//                               that spans businesses on purpose (seed, CLI).
//                               Grep for runAsSystem to review every use.
//   currentBusinessId()       - the business id, or an error when there is
//                               none (so nothing can run unscoped by mistake)

const { AsyncLocalStorage } = require("node:async_hooks");

const storage = new AsyncLocalStorage();

// A programming error (a query ran outside any business), never a client
// mistake: the error handler answers 500 without details.
class TenantContextError extends Error {
  constructor(message) {
    super(message);
    this.name = "TenantContextError";
  }
}

const isBusinessId = (value) => Number.isInteger(value) && value > 0;

// Prisma queries are lazy: a query starts only when .then() is called on it.
// So `runAsSystem(reason, () => prisma.user.findUnique(...))` would hand the
// query back unstarted, the caller's `await` would start it AFTER the scope
// ended, and it would run with no business (the extension then fails closed).
// Calling .then() here, inside the scope, starts any returned query (or other
// thenable) while the scope is still current. Plain values pass unchanged.
const runInScope = (scope, fn) =>
  storage.run(scope, () => {
    const result = fn();
    return result !== null &&
      (typeof result === "object" || typeof result === "function") &&
      typeof result.then === "function"
      ? result.then((value) => value)
      : result;
  });

const runWithBusiness = (businessId, fn) => {
  if (!isBusinessId(businessId)) {
    throw new TenantContextError(
      "runWithBusiness needs a positive integer business id",
    );
  }
  return runInScope(Object.freeze({ businessId }), fn);
};

const runAsSystem = (reason, fn) => {
  if (typeof reason !== "string" || reason.trim() === "") {
    throw new TenantContextError("runAsSystem needs a reason");
  }
  return runInScope(Object.freeze({ system: reason }), fn);
};

// { businessId } | { system } | null
const getTenantScope = () => storage.getStore() ?? null;

const currentBusinessId = () => {
  const scope = storage.getStore();
  if (!scope || !isBusinessId(scope.businessId)) {
    throw new TenantContextError(
      "No business in context: this code must run inside a logged-in request",
    );
  }
  return scope.businessId;
};

module.exports = {
  TenantContextError,
  runWithBusiness,
  runAsSystem,
  getTenantScope,
  currentBusinessId,
};
