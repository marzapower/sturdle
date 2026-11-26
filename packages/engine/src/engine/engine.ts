import os from "node:os";

import { type FunctionDefinition, type Payload } from "../types.js";
import { emitEngineEvent, type EngineEventListener } from "../telemetry.js";

import type { DatabaseAdapter, Job } from "../database/types.js";
import type { Chatter } from "./messenger.js";
import type { QueueConfig } from "./shared.js";
import { ApiHelper } from "./apiHelper.js";
import { AsyncScheduler } from "./asyncScheduler.js";
import { CronScheduler } from "./cronScheduler.js";
import { DatabaseEngine } from "./database-engine.js";
import { Dispatcher } from "./dispatcher.js";
import { Event, Messenger } from "./messenger.js";
import { Gate, PASS_INTERVAL_MS, type PassReport, TickError, type TickResult } from "./pass.js";
import { Queue } from "./queue.js";
import { JobRegistry } from "./registry.js";
import { defaultQueues, settlesWithin, SHUTDOWN_WAIT_MS, Stoppable } from "./shared.js";

/**
 * How the engine's work advances: "standalone" runs a loop in the process, "on-demand" arms no
 * timer of its own and works only while `tick()` runs.
 */
export type EngineMode = "standalone" | "on-demand";

/** The mode asked for, else the one of the `STURDLE_MODE` environment variable, else standalone. */
function resolveMode(requested: EngineMode | undefined): EngineMode {
  // Platforms often export a variable nobody set as empty: a blank one counts as unset.
  const fromEnvironment = process.env.STURDLE_MODE?.trim() ? process.env.STURDLE_MODE : undefined;
  const mode: string = requested ?? fromEnvironment ?? "standalone";
  if (mode !== "standalone" && mode !== "on-demand") {
    throw new Error(`Invalid Sturdle mode "${mode}": expected "standalone" or "on-demand"`);
  }
  return mode;
}

/** `value`, if it is a finite number of milliseconds within the bound; throws naming `option`. */
function requireMilliseconds(
  option: string,
  value: number,
  bound: "greater than zero" | "zero or more",
): number {
  const withinBound = bound === "zero or more" ? value >= 0 : value > 0;
  if (!Number.isFinite(value) || !withinBound) {
    throw new Error(`${option} must be a finite number of milliseconds, ${bound}: got ${value}`);
  }
  return value;
}

function emptyTickResult(): TickResult {
  return {
    skipped: false,
    jobs: { completed: 0, failed: 0, suspended: 0 },
    cronsFired: 0,
    delayedPromoted: 0,
    staleReleased: 0,
    budgetExhausted: false,
    hasMore: false,
  };
}

export interface EngineStats {
  workers: {
    total: number;
    available: number;
    running: number;
  };
  queues: {
    name: string;
    concurrency: number;
    priority: number;
    runningJobs: number;
  }[];
  jobs: {
    queued: number;
    processing: number;
    completed: number;
    failed: number;
  };
  system: {
    uptime: number;
    isHealthy: boolean;
    registeredQueues: number;
    instanceId: string;
    startedAt: string; // ISO
    nodeVersion: string;
    staleJobsDeadlineMs: number;
    registeredJobs: {
      total: number;
      events: number;
      crons: number;
    };
  };
}

export interface EngineHealthStatus {
  healthy: boolean;
  timestamp: Date;
  checks: {
    database: { healthy: boolean; latencyMs?: number; error?: string };
    workers: { healthy: boolean; available: number; total: number };
    queues: { healthy: boolean; activeQueues: number; issues?: string[] };
    memory: { healthy: boolean; queueSize: number; maxQueueSize: number };
    performance: {
      healthy: boolean;
      avgJobDurationMs?: number;
      p95JobDurationMs?: number;
      throughputPerMin?: number;
      totalJobsProcessed?: number;
    };
  };
  overall: {
    status: "healthy" | "degraded" | "unhealthy";
    issues: string[];
  };
}

export interface EngineOptions {
  databaseAdapter: DatabaseAdapter;
  queues?: QueueConfig[];
  maxWorkers?: number;
  staleJobsDeadlineMs?: number;
  /**
   * How late a cron occurrence may be and still be fired, in milliseconds. An older one is recorded
   * as seen and not fired. A finite number, zero or more. Default one hour.
   */
  cronMaxLatenessMs?: number;
  instanceId?: string;
  /** Default: the `STURDLE_MODE` environment variable if set and not blank, else "standalone". */
  mode?: EngineMode;
  /**
   * "on-demand" only: how long a tick may keep claiming jobs, in milliseconds, when `tick()` is
   * not given a budget. Keep it below the time limit of whatever calls `tick()`. Default 50 000.
   */
  tickBudgetMs?: number;
  /**
   * "on-demand" only: once less than this is left of its budget, a tick claims nothing more, in
   * milliseconds. Never counts for more than half of the budget. Default 5 000.
   */
  tickClaimMarginMs?: number;
  /**
   * How long work may be overdue (a job waiting to be claimed, or a delayed one past its time)
   * before `onEvent` receives `engine.lag` for its queue, in milliseconds. "standalone" looks at
   * the cadence of the stale sweep (`staleJobsDeadlineMs`); "on-demand" at the start of every tick
   * and after an `addJob()`, there at most once per `lagWarningMs`. Without an `onEvent` it does not
   * look at all. Default 300 000.
   */
  lagWarningMs?: number;
  /** Telemetry hook: called for engine-level events (errors, dropped/dead-lettered jobs, ...). */
  onEvent?: EngineEventListener;
}

export class Engine extends Stoppable implements Chatter {
  // A live job renews its lease every Dispatcher.heartbeatIntervalMs (30s), so this only needs
  // to catch orphaned jobs (crashed process, dead instance) — kept short instead of a long default.
  static readonly defaultStaleJobsDeadlineMs = 5 * 60 * 1000;
  static readonly defaultTickBudgetMs = 50_000;
  static readonly defaultTickClaimMarginMs = 5_000;
  static readonly defaultLagWarningMs = 5 * 60_000;
  private static delayedGateMs = 1000;
  private static cronGateMs = 1000;

  readonly mode: EngineMode;
  queues: Queue[];
  private dispatcher: Dispatcher;
  private asyncScheduler: AsyncScheduler;
  private cronScheduler: CronScheduler;
  private staleGate: Gate;
  private delayedGate = new Gate(Engine.delayedGateMs);
  private cronGate = new Gate(Engine.cronGateMs);
  private enqueueLagGate: Gate; // "on-demand": how often addJob() looks for lag
  private stopRequested = false;
  private databaseClosed = false; // a shutdown has reached the disconnection
  private claimCutShort = false; // as reported by the loop's last pass
  private lastPass?: Promise<PassReport>; // the pass under way, or the last one
  private starting?: Promise<void>;
  private ready = false; // connected and wired: jobs can be enqueued
  private activeTick?: Promise<TickResult>;
  private rerunRequested = false; // a tick was asked for while one was running
  private tickBudgetMs: number;
  private tickClaimMarginMs: number;
  private lagWarningMs: number;
  private onEvent?: EngineEventListener;
  protected databaseEngine: DatabaseEngine;
  private startTime: Date;
  private apiHelper: ApiHelper;
  private completedJobs = 0;
  private failedJobs = 0;
  private staleJobsDeadlineMs: number;
  private instanceId: string;

  // Performance metrics tracking
  private jobStartTimes = new Map<string, number>(); // jobId -> start timestamp
  private jobDurations: number[] = []; // Rolling window of job durations
  private maxMetricsHistory = 1000; // Keep last 1000 job durations

  constructor({
    databaseAdapter,
    queues = defaultQueues,
    maxWorkers,
    staleJobsDeadlineMs,
    cronMaxLatenessMs,
    instanceId,
    mode,
    tickBudgetMs,
    tickClaimMarginMs,
    lagWarningMs,
    onEvent,
  }: EngineOptions) {
    super(new Messenger());

    this.mode = resolveMode(mode);
    this.tickBudgetMs = requireMilliseconds(
      "tickBudgetMs",
      tickBudgetMs ?? Engine.defaultTickBudgetMs,
      "greater than zero",
    );
    this.tickClaimMarginMs = requireMilliseconds(
      "tickClaimMarginMs",
      tickClaimMarginMs ?? Engine.defaultTickClaimMarginMs,
      "zero or more",
    );
    this.lagWarningMs = requireMilliseconds(
      "lagWarningMs",
      lagWarningMs ?? Engine.defaultLagWarningMs,
      "greater than zero",
    );
    this.enqueueLagGate = new Gate(this.lagWarningMs);
    this.onEvent = onEvent;
    this.databaseEngine = new DatabaseEngine({ adapter: databaseAdapter });
    this.staleJobsDeadlineMs = staleJobsDeadlineMs ?? Engine.defaultStaleJobsDeadlineMs;
    this.instanceId = instanceId ?? `${os.hostname()}-${process.pid}`;

    this.queues = queues
      .sort((a, b) => a.priority - b.priority)
      .map((queue) => new Queue(queue, this.databaseEngine, this.instanceId, this.messenger));
    this.dispatcher = new Dispatcher(
      maxWorkers ?? 10,
      this.databaseEngine,
      this.messenger,
      (jobId, startedAt) => this.trackJobStart(jobId, startedAt),
      onEvent,
    );
    this.asyncScheduler = new AsyncScheduler();
    this.cronScheduler = new CronScheduler(this.databaseEngine, {
      enqueue: (code) => this.dispatcher.enqueueJob(code, {}, {}),
      cronMaxLatenessMs,
    });
    this.staleGate = new Gate(this.staleJobsDeadlineMs);
    this.startTime = new Date();

    this.waitForStoppable(this.dispatcher);

    this.apiHelper = new ApiHelper(this);
    this.cycleIntervalMs = PASS_INTERVAL_MS;
  }

  /**
   * Connects, migrates and readies queues and workers; in "standalone" it also starts the loop.
   * Calls made once it has started, or while it is starting, share that one start. In "on-demand"
   * `tick()` and `addJob()` call it themselves. Once a shutdown has been requested it rejects: an
   * engine does not start again. A start that a shutdown stopped waiting for rejects too.
   */
  start(): Promise<void> {
    if (this.stopRequested) {
      return Promise.reject(this.shutDownError());
    }
    this.starting ??= this.startOnce().catch((error: unknown) => {
      this.starting = undefined; // a start that failed can be tried again
      throw error;
    });
    return this.starting;
  }

  private async startOnce(): Promise<void> {
    await this.connectAndWire();

    if (this.mode === "standalone") {
      void this.healthCheck();

      await this.startCycle();
    }

    // The shutdown stopped waiting for this start, and has gone on to disconnect.
    if (this.databaseClosed) {
      throw this.shutDownError();
    }

    this.logger.info("Engine started");
  }

  /** Connects and migrates, then wires events, queues and workers. Starts no loop. */
  private async connectAndWire(): Promise<void> {
    await this.databaseEngine.initialize();

    // The shutdown went on without this start: what it has just connected would stay open.
    if (this.databaseClosed) {
      await this.databaseEngine.shutdown();
      throw this.shutDownError();
    }

    this.setupEvents();

    await Promise.all(
      this.queues.map(async (queue) => {
        await queue.start();
      }),
    );

    this.registerQueues();

    await this.dispatcher.start();

    this.ready = true;
  }

  /** The engine's loop: one pass per cycle. It must not throw, or the loop would stop for good. */
  async runCycle() {
    // After a shutdown request nothing new is promoted, fired or claimed.
    if (this.stopRequested) {
      return;
    }

    const report = await this.runPass({ claim: true });
    this.claimCutShort = report.claimCutShort;
    this.logPassErrors(report);
  }

  /**
   * No pause after a pass that left claiming to do: the next one follows through a zero-delay
   * timer, so that timers and I/O still get their turn.
   */
  protected override nextCycleDelayMs(): number {
    return this.claimCutShort ? 0 : super.nextCycleDelayMs();
  }

  /** The loop ends for good with the first shutdown request. */
  protected override keepsCycling(): boolean {
    return !this.stopRequested;
  }

  /**
   * "on-demand" only: checks for lag (`engine.lag`), runs passes until the engine is idle or too
   * little of the budget is left to claim, waits for the jobs in flight and reports what happened.
   * A job delayed into the future is left to a later tick. The budget bounds the claiming and
   * cannot abort a handler: jobs in flight are waited for even past it. Once it is spent, a job
   * whose run has completed a step is suspended at its next one that is neither a replay nor inside
   * a `step.run` callback, to be resumed by a later tick; a handler with no steps runs to its end.
   * Called while a tick of this engine is running, it returns a skipped result at once and has the
   * running one make another full pass before it ends, budget permitting.
   *
   * Rejects with a `TickError` if part of the work failed, with the cause itself if the engine
   * cannot start, and if `budgetMs` is not a finite number above zero. A tick that rejects before
   * it has waited for its jobs to end clears the yield deadline while they may still be running.
   * Once a shutdown has been requested it does nothing and resolves with zero counts.
   */
  async tick({ budgetMs }: { budgetMs?: number } = {}): Promise<TickResult> {
    if (this.mode !== "on-demand") {
      throw new Error("tick() is only available in on-demand mode");
    }

    const budget = requireMilliseconds(
      "budgetMs",
      budgetMs ?? this.tickBudgetMs,
      "greater than zero",
    );

    // One tick at a time: it is also what keeps a single caller of `runPass`.
    if (this.activeTick) {
      this.rerunRequested = true;
      return { ...emptyTickResult(), skipped: true };
    }

    const claimMarginMs = Math.min(this.tickClaimMarginMs, budget / 2);
    const deadline = Date.now() + budget;

    this.rerunRequested = false;
    this.activeTick = this.runTick(deadline, claimMarginMs).finally(() => {
      this.activeTick = undefined;
    });
    return this.activeTick;
  }

  private async runTick(deadline: number, claimMarginMs: number): Promise<TickResult> {
    // After a shutdown request the engine must not connect again.
    if (!this.stopRequested) {
      await this.start();
    }

    const result = emptyTickResult();
    const errors: unknown[] = [];
    // Asked before the passes: afterwards, what had been waiting would already be claimed.
    if (!this.stopRequested) {
      await this.checkLag(errors);
      this.logErrors("Could not check for lag:", errors);
    }
    const before = this.dispatcher.outcomes;
    this.resetGates();

    // Kept until the jobs in flight have ended: they are the ones that can outlive the budget.
    this.dispatcher.setYieldDeadline(deadline);
    try {
      await this.runTickPasses(deadline, claimMarginMs, result, errors);
      await this.dispatcher.waitForIdle();
    } finally {
      this.dispatcher.setYieldDeadline(null);
    }

    const after = this.dispatcher.outcomes;
    result.jobs = {
      completed: after.completed - before.completed,
      failed: after.failed - before.failed,
      suspended: after.suspended - before.suspended,
    };
    if (result.budgetExhausted) {
      const logged = errors.length;
      result.hasMore = await this.hasOverdueWork(errors);
      this.logErrors("Could not look for overdue work:", errors.slice(logged));
    }

    if (errors.length > 0) {
      throw new TickError(errors, result);
    }
    return result;
  }

  /** Adds what each pass of a tick did to `result`, and what it could not do to `errors`. */
  private async runTickPasses(
    deadline: number,
    claimMarginMs: number,
    result: TickResult,
    errors: unknown[],
  ): Promise<void> {
    // A shutdown ends the tick: nothing new is promoted, fired or claimed then.
    while (!this.stopRequested) {
      const claim = deadline - Date.now() >= claimMarginMs;
      const settledBefore = this.settledJobs();
      const report = await this.runPass({ claim });

      result.cronsFired += report.cronsFired;
      result.delayedPromoted += report.delayedPromoted;
      result.staleReleased += report.staleReleased;
      this.logPassErrors(report);
      errors.push(...report.errors);

      if (!claim) {
        result.budgetExhausted = true;
        return;
      }

      const idle =
        this.dispatcher.busyWorkers === 0 &&
        this.dispatcher.bufferedJobs === 0 &&
        report.claimed === 0 &&
        report.delayedPromoted === 0 &&
        !report.claimCutShort &&
        // A job that ended during the pass may have made room, or left work, after the pass looked.
        this.settledJobs() === settledBefore;

      if (idle) {
        if (!this.rerunRequested) return;
        this.rerunRequested = false;
        this.resetGates();
        continue;
      }

      await new Promise<void>((resolve) => {
        setTimeout(resolve, report.claimCutShort ? 0 : PASS_INTERVAL_MS);
      });
    }
  }

  /** How many of the jobs this engine assigned have ended, however they did. */
  private settledJobs(): number {
    const { completed, failed, suspended } = this.dispatcher.outcomes;
    return completed + failed + suspended;
  }

  /** Whether any queue has overdue work. A queue that cannot be asked is added to `errors`. */
  private async hasOverdueWork(errors: unknown[]): Promise<boolean> {
    for (const queue of this.queues) {
      try {
        if ((await this.databaseEngine.getOldestOverdueAt(queue.name)) !== null) {
          return true;
        }
      } catch (error) {
        errors.push(error);
      }
    }
    return false;
  }

  /**
   * Emits `engine.lag` for each queue whose oldest overdue work has been due for longer than
   * `lagWarningMs`. The queues are asked all at once; none is when there is no listener to tell.
   * Never throws: a queue that cannot be asked is added to `errors`.
   */
  private async checkLag(errors: unknown[]): Promise<void> {
    if (!this.onEvent) return;

    await Promise.all(
      this.queues.map(async ({ name }) => {
        try {
          const oldestAt = await this.databaseEngine.getOldestOverdueAt(name);
          if (!oldestAt) return;
          const ageMs = Date.now() - oldestAt.getTime();
          if (ageMs > this.lagWarningMs) {
            emitEngineEvent(this.onEvent, { type: "engine.lag", queue: name, ageMs, oldestAt });
          }
        } catch (error) {
          errors.push(error);
        }
      }),
    );
  }

  /**
   * "on-demand" only: lets the application's own traffic report a wake-up that never comes, with
   * at most one check per `lagWarningMs`. A failure is logged and goes no further.
   */
  private async checkLagAfterEnqueue(): Promise<void> {
    const now = Date.now();
    // Not during a shutdown: the database is about to be disconnected.
    if (this.stopRequested || !this.enqueueLagGate.due(now)) return;
    this.enqueueLagGate.mark(now);

    const errors: unknown[] = [];
    await this.checkLag(errors);
    for (const error of errors) {
      this.logger.warn("Could not check for lag:", error);
    }
  }

  /** Every step of the next pass is due. */
  private resetGates(): void {
    this.staleGate.reset();
    this.delayedGate.reset();
    this.cronGate.reset();
  }

  private logPassErrors(report: PassReport): void {
    this.logErrors("Error during engine pass:", report.errors);
  }

  private logErrors(message: string, errors: unknown[]): void {
    for (const error of errors) {
      this.logger.error(message, error);
    }
  }

  /**
   * One pass of the engine: release stale jobs and expired locks, promote delayed jobs and fire
   * crons (each only if due), then assign and claim jobs. In "standalone" it also checks for lag,
   * as often as it looks for stale jobs. Never throws: a step that fails is reported in `errors`
   * and the following ones still run.
   *
   * Called by the engine's own drivers only, and left out of the published types. It is not
   * re-entrant: only one driver of an engine calls it at a time, the loop in "standalone" and the
   * running tick in "on-demand".
   *
   * @internal
   */
  runPass({ claim }: { claim: boolean }): Promise<PassReport> {
    this.lastPass = this.performPass(claim);
    return this.lastPass;
  }

  private async performPass(claim: boolean): Promise<PassReport> {
    const report: PassReport = {
      claimed: 0,
      delayedPromoted: 0,
      staleReleased: 0,
      cronsFired: 0,
      claimCutShort: false,
      errors: [],
    };

    const attempt = async (step: () => Promise<void>) => {
      try {
        await step();
      } catch (error) {
        report.errors.push(error);
      }
    };
    // Marked before running: a step that fails is tried again after its interval, not at once.
    const attemptIfDue = async (gate: Gate, step: () => Promise<void>) => {
      const now = Date.now();
      if (!gate.due(now)) return;
      gate.mark(now);
      await attempt(step);
    };

    await attemptIfDue(this.staleGate, async () => {
      // "on-demand" checks elsewhere. Asked first: what has waited until now, before this pass
      // releases, promotes or claims anything.
      if (this.mode === "standalone") await this.checkLag(report.errors);
      await this.releaseStaleWork(report);
    });
    await attemptIfDue(this.delayedGate, async () => {
      report.delayedPromoted = await this.asyncScheduler.promoteDue();
    });
    await attemptIfDue(this.cronGate, async () => {
      report.cronsFired = await this.cronScheduler.runDue();
    });
    await attempt(async () => {
      const { claimed, cutShort } = await this.dispatcher.assignAndClaim(claim);
      report.claimed = claimed;
      report.claimCutShort = cutShort;
    });

    return report;
  }

  private async releaseStaleWork(report: PassReport): Promise<void> {
    for (const queue of this.queues) {
      const releasedCount = await this.databaseEngine.releaseStaleJobs(
        queue.name,
        this.staleJobsDeadlineMs,
      );
      if (releasedCount > 0) {
        report.staleReleased += releasedCount;
        this.logger.warn(`Released ${releasedCount} stale jobs from queue "${queue.name}"`);
      }
    }

    const cleanedLocksCount = await this.databaseEngine.cleanupExpiredLocks();
    if (cleanedLocksCount > 0) {
      this.logger.debug(`Cleaned up ${cleanedLocksCount} expired locks`);
    }
  }

  registerJobs(functions: FunctionDefinition[]) {
    functions.forEach((func) => {
      JobRegistry.register(func);
    });
  }

  private registerQueues(): void {
    for (const queue of this.queues) {
      this.dispatcher.registerQueue(queue);
      this.asyncScheduler.registerQueue(queue);
    }
  }

  setupEvents() {
    this.messenger.listen(this, Event.JobCompleted, (job: Job) => {
      this.completedJobs++;
      this.trackJobCompletion(job);
    });

    this.messenger.listen(this, Event.JobFailed, (job: Job) => {
      this.failedJobs++;
      this.trackJobCompletion(job); // Track duration even for failed jobs
    });

    this.messenger.listen(this, Event.JobSuspended, (job: Job) => {
      // A suspension is neither a completion nor a failure: just discard the in-flight start
      // time so it doesn't linger in jobStartTimes or skew durations on the eventual resume.
      this.jobStartTimes.delete(job.id);
    });

    // Note: Job start times are tracked when jobs transition to processing status
    // This would require integration with dispatcher to call trackJobStart()
  }

  private trackJobCompletion(job: Job): void {
    const startTime = this.jobStartTimes.get(job.id);
    if (startTime && job.completedAt) {
      const duration = job.completedAt.getTime() - startTime;
      this.jobDurations.push(duration);

      if (this.jobDurations.length > this.maxMetricsHistory) {
        this.jobDurations.shift();
      }

      this.jobStartTimes.delete(job.id);
    }
  }

  // Called when job starts processing - public for dispatcher integration
  trackJobStart(jobId: string, startTime: Date): void {
    this.jobStartTimes.set(jobId, startTime.getTime());
  }

  private calculateAverageJobDuration(): number {
    if (this.jobDurations.length === 0) return 0;
    const sum = this.jobDurations.reduce((acc, duration) => acc + duration, 0);
    return Math.round(sum / this.jobDurations.length);
  }

  private calculatePercentile(percentile: number): number {
    if (this.jobDurations.length === 0) return 0;

    const sorted = [...this.jobDurations].sort((a, b) => a - b);
    const index = Math.ceil((percentile / 100) * sorted.length) - 1;
    return Math.round(sorted[Math.max(0, index)] || 0);
  }

  getPerformanceMetrics() {
    return {
      totalJobs: this.completedJobs + this.failedJobs,
      completedJobs: this.completedJobs,
      failedJobs: this.failedJobs,
      successRate:
        this.completedJobs + this.failedJobs > 0
          ? Math.round((this.completedJobs / (this.completedJobs + this.failedJobs)) * 100)
          : 0,
      avgDurationMs: this.calculateAverageJobDuration(),
      p50DurationMs: this.calculatePercentile(50),
      p95DurationMs: this.calculatePercentile(95),
      p99DurationMs: this.calculatePercentile(99),
      throughputPerMin: this.calculateThroughput(),
      activeJobs: this.jobStartTimes.size,
      queuedJobs: this.dispatcher.getStats().queuedJobs,
    };
  }

  private calculateThroughput(): number {
    const uptimeMinutes = (Date.now() - this.startTime.getTime()) / (1000 * 60);
    return uptimeMinutes > 0 ? Math.round((this.completedJobs / uptimeMinutes) * 100) / 100 : 0;
  }

  get conn(): DatabaseEngine {
    return this.databaseEngine;
  }

  /**
   * Enqueues one run of a job; a cold "on-demand" engine is started first. Once a shutdown has
   * been requested nothing is started: an engine that had not started by then rejects. A started
   * one takes jobs during its shutdown too, for as long as the database is open. In "on-demand"
   * with an `onEvent` listener, once the job is stored, at most once per `lagWarningMs`, it also
   * waits for a check for lag (`engine.lag`), which cannot make it reject.
   */
  async addJob<T extends Payload>(
    jobCode: string,
    payload: T,
    options?: Partial<{ delayUntil?: Date; priority?: number; maxAttempts?: number }>,
  ): Promise<string> {
    if (!this.ready) {
      this.assertNotShutDown();
      // Nothing else starts an "on-demand" engine on the way to its first job.
      if (this.mode === "on-demand") {
        await this.start();
        // Requested while the engine was starting: the database is about to be disconnected.
        this.assertNotShutDown();
      }
    }
    const jobId = await this.dispatcher.enqueueJob(jobCode, payload, options);
    if (this.mode === "on-demand") {
      await this.checkLagAfterEnqueue();
    }
    return jobId;
  }

  /** From here on no new work starts: no pass, no claim, and no connection to the database. */
  private requestStop(): void {
    this.stopRequested = true;
    this.dispatcher.stopClaiming();
  }

  private assertNotShutDown(): void {
    if (this.stopRequested) {
      throw this.shutDownError();
    }
  }

  private shutDownError(): Error {
    return new Error("The engine has been shut down");
  }

  async healthCheck(): Promise<boolean> {
    const detailedHealth = await this.getDetailedHealthStatus();
    return detailedHealth.healthy;
  }

  async getDetailedHealthStatus(): Promise<EngineHealthStatus> {
    const timestamp = new Date();
    const issues: string[] = [];

    const dbStart = Date.now();
    let databaseCheck;
    try {
      const dbHealth = await this.databaseEngine.healthCheck();
      const latencyMs = Date.now() - dbStart;
      databaseCheck = {
        healthy: dbHealth.healthy,
        latencyMs,
        error: dbHealth.message,
      };
      if (!dbHealth.healthy) {
        issues.push(`Database unhealthy: ${dbHealth.message}`);
      }
      if (latencyMs > 1000) {
        issues.push(`Database high latency: ${latencyMs}ms`);
      }
    } catch (error) {
      databaseCheck = {
        healthy: false,
        error: error instanceof Error ? error.message : String(error),
      };
      issues.push(`Database check failed: ${databaseCheck.error}`);
    }

    const dispatcherStats = this.dispatcher.getStats();
    const workersCheck = {
      healthy: dispatcherStats.totalWorkers > 0 && dispatcherStats.availableWorkers > 0,
      available: dispatcherStats.availableWorkers,
      total: dispatcherStats.totalWorkers,
    };
    if (dispatcherStats.totalWorkers === 0) {
      issues.push("No workers available");
    } else if (dispatcherStats.availableWorkers === 0) {
      issues.push("All workers busy");
    }

    const queueIssues: string[] = [];
    for (const queue of this.queues) {
      const queueStats = queue.getStats();
      if (queueStats.runningJobs >= queueStats.concurrency) {
        queueIssues.push(`Queue ${queue.name} at capacity`);
      }
    }
    const queuesCheck = {
      healthy: queueIssues.length === 0,
      activeQueues: this.queues.length,
      issues: queueIssues.length > 0 ? queueIssues : undefined,
    };
    issues.push(...queueIssues);

    const maxQueueSize = 1000;
    const memoryCheck = {
      healthy: dispatcherStats.queuedJobs < maxQueueSize * 0.8, // Warning at 80%
      queueSize: dispatcherStats.queuedJobs,
      maxQueueSize,
    };
    if (dispatcherStats.queuedJobs >= maxQueueSize * 0.8) {
      issues.push(`Job queue near capacity: ${dispatcherStats.queuedJobs}/${maxQueueSize}`);
    }

    const uptimeMinutes = (Date.now() - this.startTime.getTime()) / (1000 * 60);
    const throughputPerMin = uptimeMinutes > 0 ? this.completedJobs / uptimeMinutes : 0;

    // Calculate job duration percentiles
    const avgJobDurationMs = this.calculateAverageJobDuration();
    const p95JobDurationMs = this.calculatePercentile(95);

    const performanceCheck = {
      healthy: avgJobDurationMs < 30000, // Jobs should complete within 30s on average
      avgJobDurationMs,
      p95JobDurationMs,
      throughputPerMin: Math.round(throughputPerMin * 100) / 100,
      totalJobsProcessed: this.completedJobs + this.failedJobs,
    };

    if (avgJobDurationMs > 30000) {
      issues.push(`High average job duration: ${Math.round(avgJobDurationMs)}ms`);
    }

    // Overall status determination
    let overallStatus: "healthy" | "degraded" | "unhealthy";
    if (!databaseCheck.healthy || dispatcherStats.totalWorkers === 0) {
      overallStatus = "unhealthy";
    } else if (issues.length > 0) {
      overallStatus = "degraded";
    } else {
      overallStatus = "healthy";
    }

    return {
      healthy: overallStatus === "healthy",
      timestamp,
      checks: {
        database: databaseCheck,
        workers: workersCheck,
        queues: queuesCheck,
        memory: memoryCheck,
        performance: performanceCheck,
      },
      overall: {
        status: overallStatus,
        issues,
      },
    };
  }

  override async stop() {
    this.requestStop();
    await super.stop();
  }

  async gracefullyShutdown() {
    if (this.halted) {
      this.logger.debug("Engine already halted");
      return;
    }

    this.logger.debug("Gracefully shutting down engine...");
    this.messenger.emit(Event.GracefullyShutdown);

    while (!this.stopped) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 100);
      });
    }

    this.logger.info("Engine stopped");
  }

  /**
   * Stops for good and disconnects the database; `gracefullyShutdown()` calls it once the workers
   * have stopped. A start or a pass under way is waited for at most `SHUTDOWN_WAIT_MS`, then left
   * behind with a warning, and so is a disconnection that does not end. A tick whose passes are
   * over is waited for as long as its jobs take. Each worker still waits a bounded time for its job.
   */
  async shutdown() {
    this.logger.info("Engine shutting down...");
    this.requestStop();
    this.clearCycle();

    // A start or a pass under way still uses the database. How either ends is for whoever called it
    // to handle.
    const underWay = Promise.allSettled([this.starting, this.lastPass]);
    if (await settlesWithin(underWay, SHUTDOWN_WAIT_MS)) {
      // No further pass follows: the tick under way is left to see its jobs end, however long.
      await this.activeTick?.catch(() => {});
    } else {
      this.logger.warn(
        `Shutdown going on: a start or a pass is still under way after ${SHUTDOWN_WAIT_MS} ms`,
      );
    }

    await this.dispatcher.shutdown();

    await this.disconnect();

    this.logger.info("Engine shutdown completed");
  }

  private async disconnect(): Promise<void> {
    this.databaseClosed = true;
    // A pool does not close while one of its queries is still running.
    const disconnected = this.databaseEngine.shutdown();
    if (await settlesWithin(disconnected, SHUTDOWN_WAIT_MS)) {
      await disconnected; // throws what it failed with
    } else {
      this.logger.warn(
        `Shutdown going on: the database is still not disconnected after ${SHUTDOWN_WAIT_MS} ms`,
      );
    }
  }

  async getStats(): Promise<EngineStats> {
    const dispatcherStats = this.dispatcher.getStats();
    const queueStats = this.queues.map((queue) => queue.getStats());

    return {
      workers: {
        total: dispatcherStats.totalWorkers,
        available: dispatcherStats.availableWorkers,
        running: dispatcherStats.totalWorkers - dispatcherStats.availableWorkers,
      },
      queues: queueStats,
      jobs: {
        queued: dispatcherStats.queuedJobs,
        processing: dispatcherStats.totalWorkers - dispatcherStats.availableWorkers,
        completed: this.completedJobs,
        failed: this.failedJobs,
      },
      system: {
        uptime: Date.now() - this.startTime.getTime(),
        isHealthy: await this.healthCheck(),
        registeredQueues: this.queues.length,
        instanceId: this.instanceId,
        startedAt: this.startTime.toISOString(),
        nodeVersion: process.version,
        staleJobsDeadlineMs: this.staleJobsDeadlineMs,
        registeredJobs: {
          total: JobRegistry.allJobs.length,
          events: JobRegistry.allAsyncJobs.length,
          crons: JobRegistry.allCronJobs.length,
        },
      },
    };
  }

  get api(): ApiHelper {
    return this.apiHelper;
  }

  get isHealthy() {
    return this.healthCheck();
  }
}
