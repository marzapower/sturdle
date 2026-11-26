import {
  type FunctionContext,
  type FunctionDefinition,
  type Payload,
  type TaskEvent,
} from "../types.js";
import { emitEngineEvent, type EngineEventListener } from "../telemetry.js";

import type { AttemptHistoryEntry, Job, JobMetadata, JobStep } from "../database/types.js";
import type { DatabaseEngine } from "./database-engine.js";
import type { Chatter } from "./messenger.js";
import { EnhancedJob } from "../database/enhanced-job.js";
import JobLogger from "../logger.js";
import { resolveConcurrency } from "./concurrency.js";
import { Event, type Messenger } from "./messenger.js";
import { PASS_INTERVAL_MS } from "./pass.js";
import { type Queue } from "./queue.js";
import { JobRegistry } from "./registry.js";
import { Stoppable } from "./shared.js";
import { Worker } from "./worker.js";

export type OnJobAssigned = (jobId: string, startedAt: Date) => void;

/**
 * Thrown to unwind the handler when a job must be suspended (persisted as "delayed"): by
 * `step.sleep`/`step.sleepUntil` instead of blocking a worker in-process, and by a step that yields
 * because the yield deadline has passed (see `Dispatcher.setYieldDeadline`). Handled by
 * createJobHandler, never expected to escape it. A suspension thrown by a step stands even if the
 * handler catches it.
 */
export class JobSuspended extends Error {
  constructor(public readonly wakeAt: Date) {
    super(`Job suspended until ${wakeAt.toISOString()}`);
    this.name = "JobSuspended";
  }
}

/**
 * Sentinel returned by the function created by createJobHandler (and relayed by Worker) when the
 * job was suspended rather than completed or failed. Never thrown, never rejected: a normal
 * return value the caller must check for explicitly.
 */
export const JOB_SUSPENDED: unique symbol = Symbol("sturdle.job-suspended");

const noop = () => {};

// Tracks errors that already produced a `job.dead-lettered` (or other specific) telemetry event
// at the point they were raised, so the generic catch-all in Worker.executeJobAsync doesn't also
// report them as a plain `job.error`. Keyed by object identity: nothing here is ever read back,
// only checked for membership, so a WeakSet never leaks.
const reportedErrors = new WeakSet<object>();

export function markErrorReported(error: unknown): void {
  if (typeof error === "object" && error !== null) {
    reportedErrors.add(error);
  }
}

export function wasErrorReported(error: unknown): boolean {
  return typeof error === "object" && error !== null && reportedErrors.has(error);
}

export class Dispatcher extends Stoppable implements Chatter {
  private static maxQueueSize = 1000; // Prevent memory leaks
  // Interval between lease renewals for a "processing" job (see createJobHandler). Mutable so
  // tests can lower it instead of relying on fake timers.
  static heartbeatIntervalMs = 30_000;

  private workers: Set<Worker> = new Set<Worker>();
  private availableWorkers = new Set<Worker>();
  private jobQueue: Job[] = [];
  private outcomeTotals = { completed: 0, failed: 0, suspended: 0 };
  private yieldDeadline: number | null = null; // epoch milliseconds
  private claimingStopped = false;
  private registeredQueues = new Set<Queue>();
  public databaseEngine: DatabaseEngine;
  private onJobAssigned?: OnJobAssigned;
  public readonly onEvent?: EngineEventListener;

  constructor(
    maxWorkers = 10,
    databaseEngine: DatabaseEngine,
    messenger: Messenger,
    onJobAssigned?: OnJobAssigned,
    onEvent?: EngineEventListener,
  ) {
    super(messenger);

    this.databaseEngine = databaseEngine;
    this.onJobAssigned = onJobAssigned;
    this.onEvent = onEvent;
    this.logger.debug("Creating dispatcher with", maxWorkers, "workers");

    for (let i = 0; i < maxWorkers; i++) {
      this.logger.debug("Creating worker", i);
      const worker = new Worker(this, `worker-${i}`, messenger);
      this.workers.add(worker);
      this.waitForStoppable(worker);
    }
  }

  async start() {
    this.logger.debug("Starting dispatcher");

    this.setupEvents();

    await Promise.allSettled(
      Array.from(this.workers.values()).map(async (worker) => {
        await worker.start();
      }),
    );

    this.logger.info("Dispatcher started");
  }

  /**
   * For good, from the moment a shutdown is requested: no further job is claimed and none is given to
   * a worker. A job that was claimed already is handed back (see `handBackBufferedJobs`).
   */
  stopClaiming(): void {
    this.claimingStopped = true;
  }

  override async stop() {
    this.stopClaiming();
    await super.stop();
  }

  async shutdown() {
    this.logger.info("Shutting down dispatcher with", this.workers.size, "workers");
    this.stopClaiming();

    // Stop all workers gracefully
    const shutdownPromises = Array.from(this.workers).map(async (worker) => {
      try {
        await worker.shutdown();
      } catch (error) {
        this.logger.warn(`Error shutting down worker ${worker.id}:`, error);
      }
    });

    await Promise.allSettled(shutdownPromises);

    await this.handBackBufferedJobs();

    this.workers.clear();
    this.availableWorkers.clear();

    this.logger.info("Dispatcher shutdown completed");
  }

  async registerWorker(worker: Worker) {
    this.workers.add(worker);
    await worker.start();
  }

  /**
   * Registers a queue for job polling.
   */
  registerQueue(queue: Queue): void {
    this.registeredQueues.add(queue);
    this.logger.debug(`Registered queue "${queue.name}" for job polling`);
  }

  /**
   * Removes a queue from polling.
   */
  unregisterQueue(queue: Queue): void {
    this.registeredQueues.delete(queue);
    this.logger.debug(`Unregistered queue "${queue.name}" from job polling`);
  }

  private setupEvents() {
    this.messenger.listen(this, Event.WorkerReady, (worker: Worker) => {
      this.availableWorkers.add(worker);
    });

    this.messenger.listen(this, Event.WorkerJobCompleted, (worker: Worker, job: Job) => {
      this.availableWorkers.add(worker);
      this.outcomeTotals.completed++;
      this.messenger.emit(Event.JobCompleted, job);
    });

    this.messenger.listen(
      this,
      Event.WorkerJobFailed,
      (worker: Worker, job: Job, error: unknown) => {
        this.availableWorkers.add(worker);
        this.outcomeTotals.failed++;
        this.messenger.emit(Event.JobFailed, job, error);
      },
    );

    this.messenger.listen(this, Event.WorkerJobSuspended, (worker: Worker, job: Job) => {
      this.availableWorkers.add(worker);
      this.outcomeTotals.suspended++;
      this.messenger.emit(Event.JobSuspended, job);
    });
  }

  async runCycle() {
    // The dispatcher arms no timer: the engine's pass drives it through assignAndClaim.
  }

  /**
   * Assigns buffered jobs to free workers and, when `claim` is true and nothing is left buffered,
   * claims new ones while workers are free. No further claim starts once `PASS_INTERVAL_MS` has
   * elapsed, so that a backlog which never empties cannot keep the pass open. Returns the number
   * of jobs claimed, and `cutShort`: true if that bound ended the claiming while a worker was
   * still free and the last claim had returned a job. Database errors are thrown to the caller.
   * After `stopClaiming` it only hands back what is claimed and has no worker.
   */
  async assignAndClaim(claim: boolean): Promise<{ claimed: number; cutShort: boolean }> {
    const startedAt = Date.now();
    let claimed = 0;
    let cutShort = false;

    while (!this.claimingStopped && this.availableWorkers.size > 0) {
      this.assignBufferedJobs();

      if (!claim || this.jobQueue.length > 0) {
        break;
      }

      if (Date.now() - startedAt >= PASS_INTERVAL_MS) {
        cutShort = claimed > 0 && this.availableWorkers.size > 0;
        break;
      }

      const job = await this.getNextJob();
      if (!job) {
        break;
      }

      this.logger.debug("Found job", job.id);
      this.jobQueue.push(job);
      claimed++;
    }

    // Asked again here: the shutdown may have come while the last claim was under way.
    if (this.claimingStopped) {
      await this.handBackBufferedJobs();
    }

    return { claimed, cutShort };
  }

  /**
   * Makes the buffered jobs claimable again, without the attempt their claim counted: each is
   * suspended until now. Never throws: a job that cannot be handed back stays "processing" until
   * the stale sweep releases it.
   */
  private async handBackBufferedJobs(): Promise<void> {
    // Taken out of the buffer at once, so that no job is handed back twice.
    for (const job of this.jobQueue.splice(0)) {
      try {
        await this.databaseEngine.suspendJob(job.queueName, job.id, new Date());
        this.logger.info(`Handed back job ${job.id}: claimed, and not started before the shutdown`);
        this.messenger.emit(Event.JobSuspended, job);
      } catch (error) {
        this.logger.error(
          `Could not hand back job ${job.id}: it stays "processing" until the stale sweep`,
          error,
        );
      }
    }
  }

  private assignBufferedJobs(): void {
    while (this.jobQueue.length > 0 && this.availableWorkers.size > 0) {
      const worker = this.getFirstFreeWorker();
      if (!worker) {
        return; // the job stays buffered
      }
      const job = this.jobQueue.shift()!;

      try {
        this.availableWorkers.delete(worker);
        this.onJobAssigned?.(job.id, new Date());
        worker.assignJob(job);
      } catch (error) {
        console.error(`Assignment failed for job ${job.id}:`, error);

        emitEngineEvent(this.onEvent, {
          type: "job.assignment-error",
          jobId: job.id,
          code: job.code,
          error,
        });

        if (this.jobQueue.length < Dispatcher.maxQueueSize) {
          this.jobQueue.unshift(job);
        } else {
          this.logger.error(
            `Job queue at capacity (${Dispatcher.maxQueueSize}), dropping job ${job.id}`,
          );
          emitEngineEvent(this.onEvent, {
            type: "job.dropped",
            jobId: job.id,
            code: job.code,
            reason: "queue-overflow",
          });
        }
        if (worker.isAvailable) {
          this.availableWorkers.add(worker);
        }
      }
    }
  }

  private getFirstFreeWorker(): Worker | null {
    // Find the first available worker.
    while (this.availableWorkers.size > 0) {
      const worker = this.availableWorkers.values().next().value;
      if (!worker) {
        return null;
      }

      if (worker.isAvailable) {
        return worker;
      } else {
        this.availableWorkers.delete(worker);
      }
    }

    return null;
  }

  async enqueueJob<T extends Payload>(
    jobCode: string,
    payload: T,
    options?: Partial<{
      delayUntil?: Date;
      priority?: number;
      maxAttempts?: number;
      parentJobId?: string;
      metadata?: JobMetadata;
    }>,
  ) {
    const jobDefinition = JobRegistry.getDefinition(jobCode);
    if (!jobDefinition) {
      throw new Error(`Job ${jobCode} not found`);
    }

    const queue = Array.from(this.registeredQueues.values()).find(
      (q) => q.name === jobDefinition.queueName,
    );
    if (!queue) {
      throw new Error(`Queue ${jobDefinition.queueName} not found`);
    }

    const resolved = resolveConcurrency(
      jobCode,
      jobDefinition.func.concurrency,
      payload as Record<string, unknown>,
    );

    return await queue.enqueueJob(jobCode, payload, {
      ...options,
      concurrencyKey: resolved?.key,
      concurrencyLimit: resolved?.limit,
    });
  }

  private async getNextJob() {
    // Only registered queues, sorted by priority.
    const sortedQueues = Array.from(this.registeredQueues.values()).sort(
      (a, b) => a.priority - b.priority,
    );

    for (const queue of sortedQueues) {
      if (this.claimingStopped) {
        break;
      }
      const job = await queue.getNextJob();
      if (job) {
        return job;
      }
    }

    return null;
  }

  /** Workers with a job in flight. */
  get busyWorkers(): number {
    return Array.from(this.workers).filter((worker) => worker.isBusy).length;
  }

  /** Jobs claimed and still waiting for a worker. */
  get bufferedJobs(): number {
    return this.jobQueue.length;
  }

  /** Running totals of how the jobs assigned by this dispatcher ended, as a snapshot. */
  get outcomes(): { completed: number; failed: number; suspended: number } {
    return { ...this.outcomeTotals };
  }

  /**
   * Sets the time, in epoch milliseconds, from which a running job is suspended at its next step
   * instead of starting it. Not stopped: a replayed step, a step called from inside a `step.run`
   * callback, and any step of a run that has not completed one yet. `null`, the default, is no
   * deadline.
   */
  setYieldDeadline(at: number | null): void {
    this.yieldDeadline = at;
  }

  /** True once the yield deadline has passed, if one is set. */
  shouldYield(): boolean {
    return this.yieldDeadline !== null && Date.now() >= this.yieldDeadline;
  }

  /** Resolves when no worker has a job in flight. */
  async waitForIdle(): Promise<void> {
    while (this.busyWorkers > 0) {
      await Promise.allSettled(Array.from(this.workers, (worker) => worker.waitForCompletion()));
    }
  }

  getStats() {
    return {
      totalWorkers: this.workers.size,
      availableWorkers: this.availableWorkers.size,
      queuedJobs: this.jobQueue.length,
      registeredQueues: this.registeredQueues.size,
    };
  }
}

/**
 * Builds the `updateStatus` payload for moving a job straight to the dead letter queue (status
 * "failed"), tagging the attempt history entry as non-retriable and recording the dead letter
 * reason. Used by the worker when no handler is registered for the job code; createJobHandler
 * keeps its own branch because there `nonRetriable` depends on the error thrown.
 */
export function buildDeadLetterUpdate(job: Job, error: string, reason: string, failedAt: Date) {
  const entry: AttemptHistoryEntry = {
    attempt: job.attempts,
    error,
    failedAt: failedAt.toISOString(),
    nonRetriable: true,
  };
  const history = [...(job.metadata?.attemptHistory ?? []), entry];

  return {
    completedAt: failedAt,
    error,
    result: { error },
    metadata: {
      ...job.metadata,
      attemptHistory: history,
      deadLetter: { at: failedAt.toISOString(), reason },
    },
  };
}

/**
 * Calculate exponential backoff delay for job retries
 * Formula: min(baseDelay * 2^attempt + jitter, maxDelay)
 */
export function calculateExponentialBackoff(attempt: number): number {
  const baseDelayMs = 1000;
  const maxDelayMs = 5 * 60 * 1000;
  const jitterMs = Math.random() * 1000;

  const exponentialDelay = baseDelayMs * Math.pow(2, attempt - 1);
  const delayWithJitter = exponentialDelay + jitterMs;

  return Math.min(delayWithJitter, maxDelayMs);
}

export function createJobHandler(
  funcDef: FunctionDefinition<Payload>,
  dispatcher: Dispatcher,
): (job: Job) => Promise<unknown> {
  return async (job: Job): Promise<unknown> => {
    // Convert plain job to enhanced job with methods
    const enhancedJob = new EnhancedJob(job, dispatcher.databaseEngine.adapter);
    const jobId = enhancedJob.id;
    const payload = enhancedJob.payload as Payload;

    // Memoization: replay any step already completed in a prior execution of this job (retry,
    // or resume after a suspended sleep). Only "completed" steps replay — "running" (interrupted
    // by a crash) and "failed" ones are re-executed.
    const priorSteps = await dispatcher.databaseEngine.adapter.getJobSteps(jobId);
    const priorLogs = await dispatcher.databaseEngine.adapter.getJobLogs(jobId);

    // Only real runs feed the memo: a replay trace (`replayedFrom` set) is not itself a run to
    // replay from, so it is ignored here (the original step, from the attempt it really ran in,
    // is always still present in priorSteps).
    const memo = new Map<string, JobStep>();
    for (const step of priorSteps) {
      if (step.status === "completed" && step.replayedFrom === undefined) {
        memo.set(step.name, step);
      }
    }

    // Steps/logs of the current attempt are carried over: on a resume after a suspended sleep,
    // job.attempts is unchanged (suspendJob rolls it back), so new steps land in the same lane
    // as the ones already persisted for it.
    const steps: JobStep[] = priorSteps.filter((step) => step.attempt === job.attempts);
    const logger = new JobLogger(
      enhancedJob,
      priorLogs.filter((log) => log.attempt === job.attempts),
    );

    // Per-execution counter for deterministic step keys: first occurrence of a name is the name
    // itself, subsequent ones get a ":2", ":3", ... suffix.
    const occurrences = new Map<string, number>();
    const nextKey = (name: string): string => {
      const count = (occurrences.get(name) ?? 0) + 1;
      occurrences.set(name, count);
      return count === 1 ? name : `${name}:${count}`;
    };

    const heartbeat = setInterval(() => {
      dispatcher.databaseEngine.heartbeatJob(jobId).catch(noop);
    }, Dispatcher.heartbeatIntervalMs);

    // Records a zero-duration trace for a memoized step, so the current attempt's lane shows
    // that the step was skipped and why. Guarded on the current lane's own list (not on
    // `memoized.attempt !== job.attempts`): a resume after `step.sleep` in the same attempt
    // replays the steps that already ran in that lane, and those must not get a second trace
    // either. Awaited on purpose by every caller: `updateStatus("completed")` is not on
    // EnhancedJob's write chain, so an un-awaited trace could land after the job is already
    // completed.
    const recordReplay = async (key: string, memoized: JobStep): Promise<void> => {
      if (steps.some((s) => s.name === key)) return;
      const now = new Date();
      steps.push({
        name: key,
        kind: memoized.kind ?? "run",
        attempt: job.attempts,
        startedAt: now,
        completedAt: now,
        duration: 0,
        status: "completed",
        replayedFrom: memoized.attempt,
      });
      await enhancedJob.saveSteps(steps);
    };

    // The first suspension thrown in this execution. It holds whatever the handler does with the
    // exception: the job is suspended until then.
    let suspension: JobSuspended | undefined;
    const suspend = (wakeAt: Date): never => {
      suspension ??= new JobSuspended(wakeAt);
      throw suspension;
    };

    // How many `step.run` callbacks are executing.
    let runDepth = 0;

    // Whether this execution has completed a step, one that later runs replay.
    let completedAStep = false;

    // Called by every step that is not a replay, before it records or does anything; the step must
    // not go on if this throws or returns a promise (which rejects). A suspended job starts no
    // further step. Past the yield deadline the job is suspended here, due again at once, but not
    // before this execution has completed a step: every yield leaves less to do. Neither
    // interrupts a `step.run` callback: what it calls is part of that step.
    const suspendIfDue = (key: string): Promise<never> | undefined => {
      if (runDepth > 0) return undefined;
      const recorded = suspension;
      if (recorded) {
        // Thrown again only after a macrotask: a handler that retries a step whatever it throws
        // must not keep timers and I/O from running. Nothing here ends such a loop.
        return new Promise<never>((_, reject) => {
          setTimeout(() => reject(recorded), 0);
        });
      }
      if (completedAStep && dispatcher.shouldYield()) {
        logger.system.info(`Yielding before step '${key}': tick budget spent`);
        suspend(new Date());
      }
      return undefined;
    };

    logger.system.info("Running task", funcDef.name);
    logger.system.info("Job payload:", JSON.stringify(payload));

    // Update status to processing. Attempts are already incremented atomically by dequeueJob.
    await enhancedJob.updateStatus("processing", {
      startedAt: new Date(),
    });

    let result: unknown = null;

    try {
      const enhancedCtx: FunctionContext<Record<string, unknown>> & { logger: JobLogger } = {
        event: {
          data: payload,
          name: funcDef.event || "",
        },
        step: {
          sendEvent: async (id: string, event: TaskEvent<void | Payload>) => {
            const key = nextKey(`sendEvent:${id}`);
            const memoized = memo.get(key);
            if (memoized) {
              logger.system.info(`Step '${key}' replayed from attempt ${memoized.attempt}`);
              await recordReplay(key, memoized);
              return;
            }

            const refused = suspendIfDue(key);
            if (refused) return refused;

            logger.system.info(`Sending event: ${id}`);

            const startedAt = new Date();
            let stepResult: Record<string, unknown>;

            try {
              // Create a child job with a reference to the parent, tagging the currently bound
              // step (if any) so the execution timeline can anchor the child under it.
              const childJobId = await dispatcher.enqueueJob(id, event.data as Payload, {
                parentJobId: jobId,
                metadata: { spawnedBy: { jobId, step: logger.currentStep() } },
              });

              logger.system.info(`Child job created: ${childJobId} with parent: ${jobId}`);
              stepResult = { jobId: childJobId };
            } catch (err) {
              logger.error(`Failed to create child job: ${String(err)}`);
              throw err;
            }

            const completedAt = new Date();
            steps.push({
              name: key,
              kind: "sendEvent",
              attempt: job.attempts,
              startedAt,
              completedAt,
              duration: completedAt.getTime() - startedAt.getTime(),
              status: "completed",
              result: stepResult,
            });
            await enhancedJob.saveSteps(steps);
            completedAStep = true;
          },
          run: async <J>(stepName: string, fn: () => J | Promise<J>): Promise<J> => {
            const key = nextKey(stepName);
            const memoized = memo.get(key);
            if (memoized) {
              logger.system.info(`Step '${key}' replayed from attempt ${memoized.attempt}`);
              await recordReplay(key, memoized);
              return memoized.result as J;
            }

            const refused = suspendIfDue(key);
            if (refused) return refused;

            const startedAt = new Date();
            const startTs = Date.now();

            logger.system.info(`Running step '${key}'`);
            logger.bind(key);

            const stepEntry: JobStep = {
              name: key,
              kind: "run",
              attempt: job.attempts,
              startedAt,
              status: "running",
            };
            steps.push(stepEntry);

            // Persist steps so observers can see the step start immediately. Not awaited: only
            // the completed/failed write below is, so memoization stays reliable.
            enhancedJob.saveSteps(steps).catch(noop);

            try {
              let out: J;
              runDepth++;
              try {
                out = await Promise.resolve(fn());
              } finally {
                runDepth--;
              }
              const duration = Date.now() - startTs;
              stepEntry.completedAt = new Date();
              stepEntry.duration = duration;
              stepEntry.status = "completed";
              try {
                stepEntry.result = JSON.parse(JSON.stringify(out));
              } catch {
                stepEntry.result = `[${typeof out}]`;
              }
              logger.system.info(`Step '${key}' completed in ${duration}ms`);

              // Await the completed write: memoization is only reliable once this is durable.
              await enhancedJob.saveSteps(steps);
              completedAStep = true;
              return out;
            } catch (e) {
              const duration = Date.now() - startTs;
              stepEntry.completedAt = new Date();
              stepEntry.duration = duration;
              stepEntry.status = "failed";
              stepEntry.error = e instanceof Error ? e.message : String(e);
              logger.system.info(`Step '${key}' failed after ${duration}ms: ${stepEntry.error}`);

              // Await the failed write too, for the same reason.
              await enhancedJob.saveSteps(steps);
              throw e;
            } finally {
              logger.unbind();
            }
          },
          sleep: async (stepName: string, ms: number) => {
            const key = nextKey(stepName);
            const memoized = memo.get(key);
            if (memoized) {
              logger.system.info(`Step '${key}' replayed from attempt ${memoized.attempt}`);
              await recordReplay(key, memoized);
              return;
            }

            const refused = suspendIfDue(key);
            if (refused) return refused;

            if (ms <= 0) {
              return;
            }

            const now = new Date();
            const wakeAt = new Date(now.getTime() + ms);
            logger.system.info(`Sleeping for ${ms}ms`);

            steps.push({
              name: key,
              kind: "sleep",
              attempt: job.attempts,
              startedAt: now,
              completedAt: wakeAt,
              duration: ms,
              status: "completed",
              result: { wakeAt: wakeAt.toISOString() },
            });
            await enhancedJob.saveSteps(steps);

            suspend(wakeAt);
          },
          sleepUntil: async (stepName: string, date: Date | string) => {
            const key = nextKey(stepName);
            const memoized = memo.get(key);
            if (memoized) {
              logger.system.info(`Step '${key}' replayed from attempt ${memoized.attempt}`);
              await recordReplay(key, memoized);
              return;
            }

            const refused = suspendIfDue(key);
            if (refused) return refused;

            const target = typeof date === "string" ? new Date(date) : date;
            const now = new Date();
            if (target.getTime() <= now.getTime()) {
              return;
            }

            logger.system.info(`Sleeping until ${target.toISOString()}`);

            steps.push({
              name: key,
              kind: "sleep",
              attempt: job.attempts,
              startedAt: now,
              completedAt: target,
              duration: target.getTime() - now.getTime(),
              status: "completed",
              result: { wakeAt: target.toISOString() },
            });
            await enhancedJob.saveSteps(steps);

            suspend(target);
          },
        },
        logger,
      };

      result = await funcDef.func(enhancedCtx);
      // The handler caught a suspension and returned.
      if (suspension) throw suspension;
      if (result) {
        logger.system.info("Task result");
        logger.system.info(JSON.stringify(result) ?? "undefined");
      }

      // Mark the job completed and persist the result.
      await enhancedJob.updateStatus("completed", {
        completedAt: new Date(),
        result: result as Record<string, unknown>,
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } catch (e: any) {
      // `suspension` is set also when the handler caught it and then threw something else.
      const thrown: unknown = suspension ?? e;
      if (thrown instanceof JobSuspended) {
        // The suspension wins over what failed after it: logged, or it would leave no trace.
        if (e !== thrown) logger.error("Error thrown after the job was suspended", e);
        logger.system.info(`Job suspended until ${thrown.wakeAt.toISOString()}`);
        await dispatcher.databaseEngine.suspendJob(job.queueName, jobId, thrown.wakeAt);
        return JOB_SUSPENDED;
      }

      logger.error("Error running task", e);
      logger.error(`Error running function ${funcDef.name}`);

      const failedAt = new Date();
      const entry: AttemptHistoryEntry = {
        attempt: job.attempts,
        error: e instanceof Error ? e.message : String(e),
        failedAt: failedAt.toISOString(),
      };
      const history = [...(job.metadata?.attemptHistory ?? []), entry];

      const isNonRetriable = e?.name === "NonRetriableError";

      if (isNonRetriable || job.attempts >= job.maxAttempts) {
        if (isNonRetriable) {
          entry.nonRetriable = true;
        }
        logger.error("Job failed permanently", job.id);

        await enhancedJob.updateStatus("failed", {
          completedAt: failedAt,
          error: entry.error,
          result: { error: entry.error },
          metadata: {
            ...job.metadata,
            attemptHistory: history,
            deadLetter: {
              at: failedAt.toISOString(),
              reason: isNonRetriable ? "non-retriable error" : "max attempts reached",
            },
          },
        });

        emitEngineEvent(dispatcher.onEvent, {
          type: "job.dead-lettered",
          jobId: job.id,
          code: job.code,
          attempts: job.attempts,
          error: entry.error,
        });
        markErrorReported(e);

        if (funcDef.onDeadLetter) {
          try {
            await funcDef.onDeadLetter({
              payload,
              error: entry.error,
              jobId: job.id,
              attempts: job.attempts,
            });
          } catch (hookError) {
            logger.error("onDeadLetter hook failed", hookError);
            emitEngineEvent(dispatcher.onEvent, {
              type: "hook.error",
              jobId: job.id,
              code: job.code,
              hook: "onDeadLetter",
              error: hookError,
            });
          }
        }
      } else {
        const backoffDelayMs = calculateExponentialBackoff(job.attempts);
        const delayUntil = new Date(Date.now() + backoffDelayMs);
        entry.retryAt = delayUntil.toISOString();
        history[history.length - 1] = entry;

        logger.system.info(`Retrying job in ${backoffDelayMs}ms (attempt ${job.attempts})`);

        await dispatcher.databaseEngine.scheduleDelayedJob(job.queueName, job.id, delayUntil, {
          ...job.metadata,
          attemptHistory: history,
        });
      }

      throw e;
    } finally {
      clearInterval(heartbeat);
      logger.unbind();
      await Promise.all([
        enhancedJob.saveLogs(logger.logs()).catch(noop),
        enhancedJob.saveSteps(steps).catch(noop),
      ]);
    }

    return result;
  };
}
