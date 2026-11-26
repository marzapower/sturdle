import { throwCollected } from "./pass.js";
import { type Queue } from "./queue.js";
import { Loggable } from "./shared.js";

export class AsyncScheduler extends Loggable {
  private queues = new Set<Queue>();

  registerQueue(queue: Queue): void {
    this.queues.add(queue);
    this.logger.info(`Registered queue "${queue.name}" for delayed job polling`);
  }

  unregisterQueue(queue: Queue): void {
    this.queues.delete(queue);
    this.logger.info(`Unregistered queue "${queue.name}" from delayed job polling`);
  }

  /**
   * Moves the delayed jobs whose time has come back to their queue and returns how many. A queue
   * that fails does not hold back the others; what failed is thrown once all have been visited.
   */
  async promoteDue(): Promise<number> {
    const now = Date.now();
    let promoted = 0;
    const errors: unknown[] = [];

    for (const queue of this.queues) {
      try {
        const readyJobIds = await queue.getReadyDelayedJobIds(now);
        for (const jobId of readyJobIds) {
          await queue.moveJobToStream(jobId);
          promoted++;
          this.logger.info(`Moved delayed job ${jobId} to stream for queue "${queue.name}"`);
        }
      } catch (error) {
        errors.push(error);
      }
    }

    throwCollected(errors);
    return promoted;
  }

  /**
   * Returns the number of ready delayed jobs per queue.
   */
  async getDelayedJobStats(): Promise<Record<string, number>> {
    const stats: Record<string, number> = {};
    for (const queue of this.queues) {
      const readyJobIds = await queue.getReadyDelayedJobIds(Date.now());
      stats[queue.name] = readyJobIds.length;
    }
    return stats;
  }
}
