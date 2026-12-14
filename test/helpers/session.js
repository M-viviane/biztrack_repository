// Test helper: real access tokens + fake "logged-in users".
//
// The auth middleware loads the user from the database on every request
// (role, isActive, tokenVersion). Tests use a fake Prisma client, so this
// helper keeps a small list of users and answers that one lookup.
//
//   const { tokenFor, withSessionUsers } = require("./helpers/session");
//   fakePrisma.user = withSessionUsers(fakePrisma.user);
//   headers.Authorization = `Bearer ${tokenFor("ADMIN")}`;

// Only loads the token code, never Prisma: safe to require before or
// after a test installs its fake Prisma client.
const { signAccessToken } = require("../../src/utils/jwt");

// One fixed id per role, unless a test gives its own.
const ROLE_IDS = { ADMIN: 1, MANAGER: 2, STAFF: 3 };

// The business every fake user belongs to, unless a test gives its own.
const TEST_BUSINESS_ID = 1;

const sessionUsers = new Map();

// Registers the user (active, version 0 unless told otherwise) and returns
// a valid access token for them.
const tokenFor = (
  role,
  {
    id = ROLE_IDS[role] ?? 99,
    tokenVersion = 0,
    isActive = true,
    businessId = TEST_BUSINESS_ID,
  } = {},
) => {
  sessionUsers.set(id, {
    id,
    email: `user${id}@test.local`,
    role_id: id,
    isActive,
    tokenVersion,
    businessId,
    roles: role ? { name: role } : null,
  });
  return signAccessToken({ id, tokenVersion, businessId });
};

// Change a registered user, e.g. to simulate an admin deactivating them.
const updateSessionUser = (id, changes) => {
  Object.assign(sessionUsers.get(id), changes);
};

const forgetSessionUser = (id) => sessionUsers.delete(id);

// True for the middleware's lookup (it is the only one that reads
// tokenVersion), false for a service's own users query.
const isSessionLookup = (args) => args?.select?.tokenVersion === true;

const findSessionUser = (args) => {
  const user = sessionUsers.get(args.where.id);
  return user ? { ...user } : null;
};

// Wraps a fake users model (plain object or Proxy): the middleware's
// lookup is answered here, every other call goes to the original model.
const withSessionUsers = (usersModel = {}) =>
  new Proxy(usersModel, {
    get(target, key) {
      if (key !== "findUnique") return target[key];
      return async (args) => {
        if (isSessionLookup(args)) return findSessionUser(args);
        return target.findUnique ? target.findUnique(args) : null;
      };
    },
  });

module.exports = {
  ROLE_IDS,
  TEST_BUSINESS_ID,
  tokenFor,
  updateSessionUser,
  forgetSessionUser,
  isSessionLookup,
  findSessionUser,
  withSessionUsers,
};
