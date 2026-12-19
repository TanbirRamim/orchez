/**
 * How many turns a plan needs, so the person can set a budget that fits before Start, and so
 * "Continue" can offer a number instead of silently doubling the budget. Browser-safe.
 *
 * Every task takes one turn and every reviewed task one more. A review that asks for changes
 * adds two (the fix and the second look); we expect that for about half of the reviews.
 */

export interface EstimateTask {
  status?: string;
  reviewer: string | null;
}

export interface TurnEstimate {
  /** Every task once, every review once, nothing sent back. */
  min: number;
  /** With fixes for about half of the reviews. */
  likely: number;
}

export function estimateTurns(tasks: EstimateTask[]): TurnEstimate {
  let min = 0;
  let reviews = 0;
  for (const t of tasks) {
    if (t.status === 'done') continue;
    // A task in review needs only the review; any other open one (to do, working, changes asked,
    // blocked) still needs its work, plus a review when it has a reviewer.
    if (t.status !== 'review') min += 1;
    if (t.reviewer) {
      min += 1;
      reviews += 1;
    }
  }
  return { min, likely: min + 2 * Math.ceil(reviews / 2) };
}

/** A sentence for the plan when it won't fit the budget, or null when it does. */
export function budgetNote(estimate: TurnEstimate, budget: number): string | null {
  if (estimate.min > budget) {
    return `This plan needs at least ${estimate.min} turns, but the budget is ${budget}. Raise the budget, or the run will stop before it's done.`;
  }
  if (estimate.likely > budget) {
    return `This plan needs about ${estimate.likely} turns if reviews ask for fixes; the budget is ${budget}.`;
  }
  return null;
}

/** How many more turns "Continue" offers: what's left, with fixes, and at least 4. */
export function moreTurns(tasks: EstimateTask[]): number {
  return Math.min(100, Math.max(4, estimateTurns(tasks).likely));
}
