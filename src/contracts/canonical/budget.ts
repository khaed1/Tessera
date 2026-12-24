/** Default cycle-check work limit of one `validateRecordSet` call. See docs/contracts/records.md. */
export const DEFAULT_WORK_LIMIT = 10_000_000;

export class BudgetExceeded extends Error {}

/** Count steps of work, never time. Throws once the total passes the limit. */
export type Spend = (steps: number) => void;

export function workBudget(limit: number): Spend {
  // A NaN or infinite limit would never run out.
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("workLimit must be a positive safe integer");
  let spent = 0;
  return (steps) => {
    spent += steps;
    if (spent > limit) throw new BudgetExceeded();
  };
}
