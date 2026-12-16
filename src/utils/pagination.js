const prisma = require("../config/prisma");

// One page of a list, with the total number of matching rows:
//
//   { data: [...rows of this page], meta: { page, limit, total } }
//
// total counts every row that matches `where` (all filters applied), not
// only this page. The count and the page run at the same time on two pool
// connections, NOT in one transaction: inside a transaction Prisma loads
// nested includes (sales, purchases) as overlapping queries on a single
// connection, which pg deprecates (an error from pg 9). If a row is added
// in the instant between the two, total can be off by that row for this
// one response; the next request is exact again.
//
// sort/order were checked by Zod against a fixed list of fields
// (src/validators/listQuery.js), so they are never free text. id is added
// as a tie-breaker: rows with the same value (same date, same name) keep a
// stable order, so no row appears on two pages or on none.
//
// The business scope (src/config/tenantExtension.js) applies to both
// queries, so total never counts another business's rows.

const orderByFor = (sort, order) =>
  sort === "id" ? [{ id: order }] : [{ [sort]: order }, { id: order }];

const paginate = async (
  modelName,
  { where = {}, page, limit, sort, order, include, select },
) => {
  const findArgs = {
    where,
    orderBy: orderByFor(sort, order),
    skip: (page - 1) * limit,
    take: limit,
  };
  if (include) findArgs.include = include;
  if (select) findArgs.select = select;

  // Started here (inside the request's business scope), awaited together.
  const [total, data] = await Promise.all([
    prisma[modelName].count({ where }),
    prisma[modelName].findMany(findArgs),
  ]);

  return { data, meta: { page, limit, total } };
};

module.exports = { paginate, orderByFor };
