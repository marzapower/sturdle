import type { DatabaseEngine } from "./database-engine.js";
import { throwCollected } from "./pass.js";
import { type JobDefinition, JobRegistry } from "./registry.js";
import { Loggable } from "./shared.js";
import { getPreviousCronRun } from "./utils.js";

export interface CronSchedulerOptions {
  /** Enqueues one run of the cron job with this code. */
  enqueue: (code: string) => Promise<unknown>;
  /** An occurrence older than this is not fired. Default one hour. */
  cronMaxLatenessMs?: number;
}

export class CronScheduler extends Loggable {
  static readonly defaultMaxLatenessMs = 60 * 60_000;
  private databaseEngine: DatabaseEngine;
  private enqueue: CronSchedulerOptions["enqueue"];
  private maxLatenessMs: number;

  constructor(
    databaseEngine: DatabaseEngine,
    { enqueue, cronMaxLatenessMs }: CronSchedulerOptions,
  ) {
    super();
    this.databaseEngine = databaseEngine;
    this.enqueue = enqueue;
    this.maxLatenessMs = cronMaxLatenessMs ?? CronScheduler.defaultMaxLatenessMs;

    // NaN would lift the bound and a negative value would drop every occurrence, both silently.
    if (!Number.isFinite(this.maxLatenessMs) || this.maxLatenessMs < 0) {
      throw new Error(
        `cronMaxLatenessMs must be a finite number of milliseconds, zero or more: got ${this.maxLatenessMs}`,
      );
    }
  }

  /**
   * Enqueues every cron job with an occurrence, at or before `now`, that no engine has seen yet and
   * returns how many. A cron that fails does not hold back the others; what failed is thrown once
   * all have been visited.
   */
  async runDue(now = new Date()): Promise<number> {
    let fired = 0;
    const errors: unknown[] = [];

    for (const cronJob of JobRegistry.allCronJobs) {
      try {
        if (await this.fireIfDue(cronJob, now)) {
          fired++;
        }
      } catch (error) {
        errors.push(error);
      }
    }

    throwCollected(errors);
    return fired;
  }

  /**
   * Several occurrences missed since the last one seen count as one, the latest. Claiming it and
   * enqueueing the job are two operations: if the second does not happen, the occurrence is lost.
   */
  private async fireIfDue({ code, func }: JobDefinition, now: Date): Promise<boolean> {
    const occurrence = getPreviousCronRun(func.cron!, now);
    const lastSeen = await this.databaseEngine.getCronState(code);

    // First time any engine sees this cron: what came due before now is never fired.
    if (lastSeen === null) {
      await this.databaseEngine.initCronState(code, now);
      return false;
    }

    if (occurrence <= lastSeen) {
      return false;
    }

    // The distributed claim: of the instances that see this occurrence, one advances the state.
    if (!(await this.databaseEngine.advanceCronState(code, occurrence))) {
      return false;
    }

    if (now.getTime() - occurrence.getTime() > this.maxLatenessMs) {
      this.logger.warn(
        `Cron job "${code}" not fired: its occurrence of ${occurrence.toISOString()} is more than ${this.maxLatenessMs} ms old`,
      );
      return false;
    }

    this.logger.info("Scheduling cron job", code);
    await this.enqueue(code);
    return true;
  }
}
