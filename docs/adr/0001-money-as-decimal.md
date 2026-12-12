# ADR 0001: Store and calculate money as DECIMAL(12,2)

- **Status:** Accepted
- **Date:** 2026-12-07
- **Story:** As an accountant, I want prices and totals stored exactly with
  two decimal places so that reports match receipts.

## Context

Money was stored in three different ways:

| Column                                                        | Old type        | Problem                                  |
| ------------------------------------------------------------- | --------------- | ---------------------------------------- |
| `product.cost_price`, `product.selling_price`                 | `INTEGER`       | No decimals at all                       |
| `purchases."total amount"`                                    | `INTEGER`       | No decimals; max about 2.1 billion       |
| `sale_items.unit_price/total_price`, `sales.total_amount`     | `DECIMAL(255,0)`| Decimals are rounded away (scale 0)      |
| `purchase_items.unit_cost/total_cost`                         | `DECIMAL(255,0)`| Same                                     |
| `"Expense".amount`                                            | `DECIMAL`       | Any scale: 3+ decimals could be stored   |

The code turned every value into a JavaScript `number` and added and
multiplied them as floats. Floats cannot hold most decimal fractions
exactly: `0.1 + 0.2` is `0.30000000000000004`. Totals could drift from what a
receipt shows, and different endpoints returned the same amount in
different shapes (`500`, `"500"`).

The business works in Rwandan francs (RWF). The franc has no minor unit in
daily use, so today all prices are whole numbers. We still want decimals:
other currencies (USD, EUR, KES) and unit costs from suppliers need them,
and adding them later would mean another migration of every money column.

## Decision

1. **Storage:** every money column is `DECIMAL(12,2)` (Prisma
   `Decimal @db.Decimal(12, 2)`): exact, two decimals, up to
   9,999,999,999.99. That is about 10 billion RWF per value, far above any
   single price or receipt for this business.
2. **Calculation:** money is only calculated with Prisma's `Decimal` (the
   decimal.js class Prisma returns for `Decimal` columns), through the
   helpers in `src/utils/money.js` (`toMoney`, `lineTotal`, `sumMoney`,
   `formatMoney`). Never with `Number(...)`, `+` or `*`.
   - A line total is unit price × whole quantity: exact, no rounding.
   - `toMoney` rounds half up to 2 decimals only as a safety net; valid
     input and stored values never need it.
3. **Input:** money in a request body may be a JSON number (`19.99`) or a
   string (`"19.99"`). It must be ≥ 0 (expenses > 0), have at most 2
   decimals and at most 10 digits before the point. Anything else is a
   **400**: we refuse `1.005` instead of rounding it, so what is stored is
   exactly what was typed. Exponents (`1e3`), commas and signs are refused.
4. **Totals that do not fit** `DECIMAL(12,2)` are refused: **400** when they
   come only from the request (a purchase), **409** when they depend on
   stored prices (a sale). They never reach the database as a 500.
5. **Output:** every money value in a JSON response is a **string with
   exactly 2 decimals**, e.g. `"1500.00"`, `"0.30"`. One Express
   `json replacer` (`moneyJsonReplacer`) does this for every `Decimal`;
   report and dashboard totals are formatted with `formatMoney`. A missing
   price stays `null`.
6. **Migration:** `prisma/migrations/20261207100000_money_decimal_12_2`
   changes all nine columns in one transaction (Postgres runs the script
   as one implicit transaction). Whole numbers convert
   without loss (`1500` → `1500.00`). Before changing anything it checks
   for values that do not fit or would be rounded (more than 2 decimals in
   `"Expense".amount`, more than 10 digits anywhere) and stops with a list
   of them, because Postgres would otherwise round them silently.

## Options considered

| Option                                   | Why not chosen                                                                                                    |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Keep JS numbers (floats)                 | Not exact; the bug this story is about.                                                                            |
| Integer minor units (cents, `BIGINT`)    | Exact too, but every read and write must multiply/divide by 100, reports in SQL need the same, and a currency with 0 or 3 decimals needs a different factor. Easy to get wrong silently. |
| Whole francs only (`INTEGER`)            | Simplest for RWF today, but not portable, and supplier unit costs can have decimals.                              |
| **`DECIMAL(12,2)` + Prisma `Decimal`**   | **Chosen.** Exact in the database and in code, readable in SQL (`1500.00`), no conversion factor, Prisma maps it natively. |

Strings in responses rather than JSON numbers: a JSON number is read as a
float by most clients (JavaScript, many JSON libraries), which would bring
the rounding problem back on the client. A string keeps the exact value and
always shows 2 decimals, like a receipt.

## Consequences

- **Breaking for API clients:** money fields that were numbers (`500`) are
  now strings (`"500.00"`). This includes product prices, sale and purchase
  totals and lines, expense amounts, and report and dashboard totals.
  Clients should display them as is, or parse them with a decimal library.
- Input with more than 2 decimals that used to be accepted is now a 400.
- Developers must use `src/utils/money.js` for any new money calculation.
  The tests check every money column is `DECIMAL(12,2)` and that sums are
  exact (`test/money.test.js`).
- The limit per value is 9,999,999,999.99. Raising it later is a cheap
  migration (`DECIMAL(14,2)` etc.), with no data change.
- Only one currency is supported; the amount has no currency code. If the
  business ever needs several currencies, add a currency column then.
