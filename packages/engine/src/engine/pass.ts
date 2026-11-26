/**
 * One pass is the unit of work of the engine: release stale jobs and expired locks, promote
 * delayed jobs, fire crons, then assign and claim jobs. `Engine.runPass` performs it, for one of
 * two drivers: the engine's loop ("standalone") or `Engine.tick()` ("on-demand").
 *
 * @internal
 */
export interface PassReport {
  claimed: number; // jobs claimed from the database in this pass
  delayedPromoted: number;
  staleReleased: number;
  cronsFired: number;
  claimCutShort: boolean; // the claim bound was hit with a worker free and jobs still coming
  errors: unknown[]; // steps that threw; the other steps still ran
}

/**
 * Pause between the passes of the engine's loop and of a tick, skipped after a pass whose claiming
 * was cut short, and about how long one pass may keep claiming: the steps that run on a cadence are
 * looked at again only when the next pass starts.
 */
export const PASS_INTERVAL_MS = 50;

/** What one `Engine.tick()` did. */
export interface TickResult {
  skipped: boolean; // another tick was running on this engine: this call did nothing itself
  jobs: { completed: number; failed: number; suspended: number }; // how the jobs run ended
  cronsFired: number;
  delayedPromoted: number;
  staleReleased: number;
  budgetExhausted: boolean; // the tick stopped because too little of its budget was left to claim
  /**
   * The budget ran out and, once the jobs in flight had ended, a queue still had overdue work: a job
   * waiting to be claimed (one held back by a concurrency limit included) or a delayed one whose
   * time had come. Jobs delayed further into the future do not count.
   */
  hasMore: boolean;
}

/**
 * `Engine.tick()` rejects with it when something the tick had to do failed, the database being
 * unreachable for instance. A job whose handler throws is not such a failure: it is counted in
 * `jobs.failed`.
 */
export class TickError extends Error {
  constructor(
    public readonly errors: unknown[], // what could not be done
    public readonly partial: TickResult, // what the tick did manage, before and after
  ) {
    super(`Tick failed with ${errors.length} ${errors.length === 1 ? "error" : "errors"}`);
    this.name = "TickError";
  }
}

/** "If due" cadence of a pass step, kept in memory. */
export class Gate {
  private markedAt?: number;

  constructor(private readonly intervalMs: number) {}

  /** True if never marked, or if the interval has elapsed since the last mark. */
  due(now: number): boolean {
    return this.markedAt === undefined || now - this.markedAt >= this.intervalMs;
  }

  mark(now: number): void {
    this.markedAt = now;
  }

  /** The next call to `due` returns true. */
  reset(): void {
    this.markedAt = undefined;
  }
}

/**
 * Throws what a step collected while carrying on past its failures: the error itself when there
 * is only one, an `AggregateError` when there are several.
 */
export function throwCollected(errors: unknown[]): void {
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, `${errors.length} operations failed`);
  }
}
