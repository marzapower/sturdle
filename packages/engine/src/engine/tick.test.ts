import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FunctionContext, FunctionDefinition } from "../types.js";

import type { Dispatcher } from "./dispatcher.js";
import {
  Engine,
  type EngineMode,
  type EngineOptions,
  InMemoryAdapter,
  JobRegistry,
  TickError,
  type TickResult,
} from "../index.js";

const QUEUE_NAME = "default";

const dispatcherOf = (engine: Engine) =>
  (engine as unknown as { dispatcher: Dispatcher }).dispatcher;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function registerJob(
  event: string,
  func: (ctx: FunctionContext) => Promise<unknown> = async () => Promise.resolve({}),
  definition: Partial<FunctionDefinition> = {},
) {
  JobRegistry.register({ name: event, event, func, ...definition });
}

/** A job that stays in flight until `release` is called; `started` resolves when it begins. */
function registerBlockedJob(event: string, definition: Partial<FunctionDefinition> = {}) {
  const started = deferred();
  const blocked = deferred();
  registerJob(
    event,
    async () => {
      started.resolve();
      await blocked.promise;
      return {};
    },
    definition,
  );
  return { started: started.promise, release: blocked.resolve };
}

const nothingDone: TickResult = {
  skipped: false,
  jobs: { completed: 0, failed: 0, suspended: 0 },
  cronsFired: 0,
  delayedPromoted: 0,
  staleReleased: 0,
  budgetExhausted: false,
  hasMore: false,
};

const engines: Engine[] = [];

function buildEngine(adapter: InMemoryAdapter, options: Partial<EngineOptions> = {}): Engine {
  const engine = new Engine({ databaseAdapter: adapter, ...options });
  engines.push(engine);
  return engine;
}

const onDemand = (adapter: InMemoryAdapter, options: Partial<EngineOptions> = {}) =>
  buildEngine(adapter, { mode: "on-demand", ...options });

/** Makes `connect` last until `release` is called, like a connection that takes its time. */
function slowConnect(adapter: InMemoryAdapter) {
  const blocked = deferred();
  const connect = adapter.connect.bind(adapter);
  const spy = vi.spyOn(adapter, "connect").mockImplementation(async () => {
    await blocked.promise;
    await connect();
  });
  return { spy, release: blocked.resolve };
}

beforeEach(() => {
  vi.stubEnv("STURDLE_MODE", undefined);
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(engines.splice(0).map((engine) => engine.gracefullyShutdown()));
  JobRegistry.cleanUp();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("Engine mode", () => {
  it("resolves the mode from the option, then STURDLE_MODE, then standalone", () => {
    expect(buildEngine(new InMemoryAdapter()).mode).toBe("standalone");

    vi.stubEnv("STURDLE_MODE", "on-demand");

    expect(buildEngine(new InMemoryAdapter()).mode).toBe("on-demand");
    expect(buildEngine(new InMemoryAdapter(), { mode: "standalone" }).mode).toBe("standalone");
  });

  it("throws on an invalid mode, naming both valid values", () => {
    const message = (value: string) =>
      `Invalid Sturdle mode "${value}": expected "standalone" or "on-demand"`;

    expect(() => buildEngine(new InMemoryAdapter(), { mode: "serverless" as EngineMode })).toThrow(
      message("serverless"),
    );

    vi.stubEnv("STURDLE_MODE", "ondemand");

    expect(() => buildEngine(new InMemoryAdapter())).toThrow(message("ondemand"));
  });

  it.each(["", "   ", "\t\n"])("treats a STURDLE_MODE of %j as unset", (value) => {
    vi.stubEnv("STURDLE_MODE", value);

    expect(buildEngine(new InMemoryAdapter()).mode).toBe("standalone");
    expect(buildEngine(new InMemoryAdapter(), { mode: "on-demand" }).mode).toBe("on-demand");
  });
});

describe("Engine tick options", () => {
  const aboveZero = (option: string, value: number) =>
    `${option} must be a finite number of milliseconds, greater than zero: got ${value}`;
  const zeroOrMore = (option: string, value: number) =>
    `${option} must be a finite number of milliseconds, zero or more: got ${value}`;
  const notFinite = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];

  it.each([...notFinite, 0, -1])("cannot be constructed with tickBudgetMs %s", (tickBudgetMs) => {
    expect(() => onDemand(new InMemoryAdapter(), { tickBudgetMs })).toThrow(
      aboveZero("tickBudgetMs", tickBudgetMs),
    );
  });

  it.each([...notFinite, -1])(
    "cannot be constructed with tickClaimMarginMs %s",
    (tickClaimMarginMs) => {
      expect(() => onDemand(new InMemoryAdapter(), { tickClaimMarginMs })).toThrow(
        zeroOrMore("tickClaimMarginMs", tickClaimMarginMs),
      );
    },
  );

  it("accepts a tickClaimMarginMs of zero", async () => {
    registerJob("tick/run");
    const engine = onDemand(new InMemoryAdapter(), { tickClaimMarginMs: 0 });
    await engine.addJob("tick/run", {});

    const result = await engine.tick();

    expect(result.jobs.completed).toBe(1);
  });

  it.each([...notFinite, 0, -1])("tick() rejects a budgetMs of %s", async (budgetMs) => {
    const engine = onDemand(new InMemoryAdapter());
    const runPass = vi.spyOn(engine, "runPass");

    await expect(engine.tick({ budgetMs })).rejects.toThrow(aboveZero("budgetMs", budgetMs));
    expect(runPass).not.toHaveBeenCalled();
  });

  it("tick() rejects an invalid budgetMs while another tick is running", async () => {
    const job = registerBlockedJob("tick/blocked");
    const engine = onDemand(new InMemoryAdapter());
    await engine.addJob("tick/blocked", {});
    const first = engine.tick();
    await job.started;

    await expect(engine.tick({ budgetMs: -1 })).rejects.toThrow(aboveZero("budgetMs", -1));

    job.release();
    expect((await first).jobs.completed).toBe(1);
  });
});

describe("Engine start", () => {
  it("arms no timer after start() in on-demand", async () => {
    vi.useFakeTimers();
    const engine = onDemand(new InMemoryAdapter());

    await engine.start();

    expect(vi.getTimerCount()).toBe(0);
  });

  it("tick() and addJob() racing a cold engine start it once", async () => {
    registerJob("tick/run");
    const adapter = new InMemoryAdapter();
    const connect = slowConnect(adapter);
    const engine = onDemand(adapter);

    const tick = engine.tick();
    const added = engine.addJob("tick/run", {});
    connect.release();
    const [result, jobId] = await Promise.all([tick, added]);

    expect(connect.spy).toHaveBeenCalledTimes(1);
    expect(result.skipped).toBe(false);
    expect(await adapter.getJob(jobId)).not.toBeNull();
  });

  it("concurrent start() calls start a standalone engine once", async () => {
    const adapter = new InMemoryAdapter();
    const connect = slowConnect(adapter);
    const engine = buildEngine(adapter);

    const starts = [engine.start(), engine.start()];
    connect.release();
    await Promise.all(starts);
    await engine.start();

    expect(connect.spy).toHaveBeenCalledTimes(1);
  });

  it("tries again after a start that failed", async () => {
    registerJob("tick/run");
    const adapter = new InMemoryAdapter();
    const failure = new Error("db down");
    vi.spyOn(adapter, "connect").mockRejectedValueOnce(failure);
    const engine = onDemand(adapter);

    await expect(engine.tick()).rejects.toBe(failure);
    await engine.addJob("tick/run", {});
    const result = await engine.tick();

    expect(result.jobs.completed).toBe(1);
  });
});

describe("Engine tick", () => {
  it("tick() throws in standalone", async () => {
    const engine = buildEngine(new InMemoryAdapter());
    const runPass = vi.spyOn(engine, "runPass");

    await expect(engine.tick()).rejects.toThrow("tick() is only available in on-demand mode");
    expect(runPass).not.toHaveBeenCalled();
  });

  it("a tick runs a pending job and returns once idle", async () => {
    registerJob("tick/run");
    const adapter = new InMemoryAdapter();
    const engine = onDemand(adapter);
    const jobId = await engine.addJob("tick/run", {});

    const result = await engine.tick();

    expect(result).toStrictEqual({ ...nothingDone, jobs: { ...nothingDone.jobs, completed: 1 } });
    expect((await adapter.getJob(jobId))?.status).toBe("completed");
  });

  it("a tick does not wait for a job delayed into the future", async () => {
    vi.useFakeTimers(); // no timer is advanced: a tick that paused would never resolve
    registerJob("tick/run");
    const adapter = new InMemoryAdapter();
    const engine = onDemand(adapter);
    await engine.addJob("tick/run", {}, { delayUntil: new Date(Date.now() + 60 * 60_000) });

    const result = await engine.tick();

    expect(result).toStrictEqual(nothingDone);
  });

  it("counts a failing handler as jobs.failed and still resolves", async () => {
    registerJob("tick/fail", async () => {
      throw new Error("boom");
    });
    registerJob("tick/sleep", async (ctx) => {
      await ctx.step.sleep("wait", 60_000);
      return {};
    });
    const engine = onDemand(new InMemoryAdapter());
    await engine.addJob("tick/fail", {});
    await engine.addJob("tick/sleep", {});

    const result = await engine.tick();

    expect(result.jobs).toStrictEqual({ completed: 0, failed: 1, suspended: 1 });
  });

  it("adds up the crons fired, the delayed jobs promoted and the stale jobs released", async () => {
    registerJob("tick/run");
    JobRegistry.register({ name: "Tick tock", cron: "* * * * *", func: async () => ({}) });
    const adapter = new InMemoryAdapter();
    // Seen more than a minute ago: its latest occurrence is due.
    await adapter.initCronState("tick-tock", new Date(Date.now() - 61_000));
    vi.spyOn(adapter, "releaseStaleJobs").mockResolvedValueOnce(2);
    const engine = onDemand(adapter);
    const jobId = await engine.addJob("tick/run", {});
    await adapter.scheduleDelayedJob(QUEUE_NAME, jobId, new Date(Date.now() - 1000));

    const result = await engine.tick();

    expect(result).toStrictEqual({
      ...nothingDone,
      jobs: { ...nothingDone.jobs, completed: 2 },
      cronsFired: 1,
      delayedPromoted: 1,
      staleReleased: 2,
    });
  });

  it("every tick runs all the steps, however soon after the previous one", async () => {
    registerJob("tick/run");
    const adapter = new InMemoryAdapter();
    const release = vi.spyOn(adapter, "releaseStaleJobs");
    const engine = onDemand(adapter);
    await engine.addJob("tick/run", {});
    await engine.tick();
    const jobId = await engine.addJob("tick/run", {});
    await adapter.scheduleDelayedJob(QUEUE_NAME, jobId, new Date(Date.now() - 1000));
    release.mockClear();

    const result = await engine.tick();

    expect(release).toHaveBeenCalledTimes(1);
    expect(result.delayedPromoted).toBe(1);
    expect(result.jobs.completed).toBe(1); // only the jobs of this tick
  });

  it("arms no timer that outlives a tick", async () => {
    vi.useFakeTimers();
    registerJob("tick/slow", async () => {
      await sleep(120);
      return {};
    });
    const engine = onDemand(new InMemoryAdapter());
    await engine.addJob("tick/slow", {});
    expect(vi.getTimerCount()).toBe(0);

    const tick = engine.tick();
    await vi.advanceTimersByTimeAsync(200);

    expect((await tick).jobs.completed).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("pauses for the pass interval between passes while a job is in flight", async () => {
    vi.useFakeTimers();
    const job = registerBlockedJob("tick/blocked");
    const engine = onDemand(new InMemoryAdapter());
    await engine.addJob("tick/blocked", {});
    const passes = vi.spyOn(engine, "runPass");

    const tick = engine.tick();
    await vi.advanceTimersByTimeAsync(49);
    const beforeTheInterval = passes.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1);
    const afterTheInterval = passes.mock.calls.length;
    job.release();
    await vi.advanceTimersByTimeAsync(100);
    await tick;

    expect(beforeTheInterval).toBe(1);
    expect(afterTheInterval).toBe(2);
  });

  it("goes on without pausing after a pass whose claiming was cut short", async () => {
    vi.useFakeTimers();
    const engine = onDemand(new InMemoryAdapter());
    await engine.start();
    const runPass = engine.runPass.bind(engine);
    // The first pass claims nothing and leaves no worker busy: only the cut makes it not idle.
    const passes = vi.spyOn(engine, "runPass").mockImplementationOnce(async (options) => ({
      ...(await runPass(options)),
      claimCutShort: true,
    }));

    const tick = engine.tick();
    await vi.advanceTimersByTimeAsync(10); // well within the pass interval
    const passesRun = passes.mock.calls.length;
    await vi.advanceTimersByTimeAsync(100);
    await tick;

    expect(passesRun).toBe(2);
  });

  it("goes on when a job ends while a pass is looking for more", async () => {
    const job = registerBlockedJob("tick/slot", { queue: "single" });
    const adapter = new InMemoryAdapter();
    const engine = onDemand(adapter, {
      queues: [
        { name: "single", concurrency: 1, priority: 10 },
        { name: QUEUE_NAME, concurrency: 1, priority: 50 },
      ],
    });
    await engine.addJob("tick/slot", {});
    await engine.addJob("tick/slot", {});
    const dequeue = adapter.dequeueJob.bind(adapter);
    let looksAtTheOtherQueue = 0;
    vi.spyOn(adapter, "dequeueJob").mockImplementation(async (queueName, consumerName) => {
      // In the second pass, with "single" found full a moment ago, its job ends.
      if (queueName === QUEUE_NAME && ++looksAtTheOtherQueue === 2) {
        job.release();
        await dispatcherOf(engine).waitForIdle();
      }
      return dequeue(queueName, consumerName);
    });

    const result = await engine.tick();

    expect(result.jobs.completed).toBe(2);
  });

  it("stops claiming when the budget is spent and reports hasMore", async () => {
    vi.useFakeTimers();
    registerJob("tick/slow", async () => {
      await sleep(150);
      return {};
    });
    const adapter = new InMemoryAdapter();
    const engine = onDemand(adapter, {
      queues: [{ name: QUEUE_NAME, concurrency: 1, priority: 50 }],
      tickClaimMarginMs: 50,
    });
    for (let i = 0; i < 3; i++) await engine.addJob("tick/slow", {});

    const tick = engine.tick({ budgetMs: 200 });
    await vi.advanceTimersByTimeAsync(1000);
    const result = await tick;

    expect(result.jobs.completed).toBeGreaterThanOrEqual(1);
    expect(result.jobs.completed).toBeLessThan(3);
    expect(result.budgetExhausted).toBe(true);
    expect(result.hasMore).toBe(true);
    // The tick waited for what it had claimed.
    expect(await adapter.countJobs(QUEUE_NAME, { status: "processing" })).toBe(0);
  });

  it("reports no work left when all that remains is delayed into the future", async () => {
    vi.useFakeTimers();
    registerJob("tick/slow", async () => {
      await sleep(150);
      return {};
    });
    const adapter = new InMemoryAdapter();
    const engine = onDemand(adapter, { tickClaimMarginMs: 10 });
    await engine.addJob("tick/slow", {});
    await engine.addJob("tick/slow", {}, { delayUntil: new Date(Date.now() + 60 * 60_000) });

    const tick = engine.tick({ budgetMs: 100 });
    await vi.advanceTimersByTimeAsync(1000);
    const result = await tick;

    expect(result.jobs.completed).toBe(1);
    expect(result.budgetExhausted).toBe(true);
    expect(result.hasMore).toBe(false);
  });

  it("takes tickBudgetMs as the budget of a tick that is given none", async () => {
    vi.useFakeTimers();
    registerJob("tick/slow", async () => {
      await sleep(150);
      return {};
    });
    const engine = onDemand(new InMemoryAdapter(), {
      queues: [{ name: QUEUE_NAME, concurrency: 1, priority: 50 }],
      tickBudgetMs: 200,
      tickClaimMarginMs: 100,
    });
    for (let i = 0; i < 3; i++) await engine.addJob("tick/slow", {});

    const tick = engine.tick();
    await vi.advanceTimersByTimeAsync(1000);
    const result = await tick;

    // Under 100 ms are left when the first job ends: nothing else is claimed.
    expect(result.jobs.completed).toBe(1);
    expect(result.budgetExhausted).toBe(true);
  });

  it("waits for a job that outlives the budget, with no more work to report", async () => {
    vi.useFakeTimers();
    registerJob("tick/slow", async () => {
      await sleep(500);
      return {};
    });
    const engine = onDemand(new InMemoryAdapter(), { tickClaimMarginMs: 50 });
    await engine.addJob("tick/slow", {});
    let settled = false;

    const tick = engine.tick({ budgetMs: 100 }).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(400);
    const settledWithTheJobInFlight = settled;
    await vi.advanceTimersByTimeAsync(200);
    const result = await tick;

    expect(settledWithTheJobInFlight).toBe(false);
    expect(result.jobs.completed).toBe(1);
    expect(result.budgetExhausted).toBe(true);
    expect(result.hasMore).toBe(false);
  });

  it("a budget below the claim margin still runs a job", async () => {
    registerJob("tick/run");
    const engine = onDemand(new InMemoryAdapter());
    await engine.addJob("tick/run", {});

    const result = await engine.tick({ budgetMs: 3000 });

    expect(result.jobs.completed).toBe(1);
  });

  it("a second tick on the same engine is skipped and makes the first run one more pass", async () => {
    const job = registerBlockedJob("tick/blocked");
    registerJob("tick/run");
    const engine = onDemand(new InMemoryAdapter());
    await engine.addJob("tick/blocked", {});

    const first = engine.tick();
    await job.started;
    const second = await engine.tick();
    await engine.addJob("tick/run", {});
    job.release();

    expect(second).toStrictEqual({ ...nothingDone, skipped: true });
    expect((await first).jobs.completed).toBe(2);
  });

  it("runs every step once more for a second tick that arrives as it is about to end", async () => {
    registerJob("tick/run");
    const adapter = new InMemoryAdapter();
    const engine = onDemand(adapter);
    const dequeue = adapter.dequeueJob.bind(adapter);
    let second: TickResult | undefined;
    // While the pass that finds nothing to do is looking: a job falls due and a tick is asked for.
    vi.spyOn(adapter, "dequeueJob").mockImplementationOnce(async (queueName, consumerName) => {
      const found = await dequeue(queueName, consumerName);
      const jobId = await engine.addJob("tick/run", {});
      await adapter.scheduleDelayedJob(QUEUE_NAME, jobId, new Date(Date.now() - 1000));
      second = await engine.tick();
      return found;
    });

    const first = await engine.tick();

    expect(second?.skipped).toBe(true);
    expect(first.delayedPromoted).toBe(1);
    expect(first.jobs.completed).toBe(1);
  });

  it("rejects with TickError carrying the partial result when the pass fails", async () => {
    registerJob("tick/slow", async () => {
      await sleep(80);
      return {};
    });
    const adapter = new InMemoryAdapter();
    const failure = new Error("db down");
    vi.spyOn(adapter, "getReadyDelayedJobs").mockRejectedValue(failure);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const engine = onDemand(adapter);
    const jobId = await engine.addJob("tick/slow", {});

    const error: unknown = await engine.tick().catch((rejection: unknown) => rejection);
    const statusAtRejection = (await adapter.getJob(jobId))?.status;

    expect(error).toBeInstanceOf(TickError);
    const { errors, partial, name } = error as TickError;
    expect(name).toBe("TickError");
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(errors[0]).toBe(failure);
    expect(partial.jobs.completed).toBe(1);
    expect(statusAtRejection).toBe("completed");
    expect(logged).toHaveBeenCalledWith(expect.any(String), "Error during engine pass:", failure);
  });

  it("rejects with TickError when it cannot tell whether work is left", async () => {
    vi.useFakeTimers();
    let jobDone = false;
    registerJob("tick/slow", async () => {
      await sleep(150);
      jobDone = true;
      return {};
    });
    const adapter = new InMemoryAdapter();
    const failure = new Error("db down");
    const getOldestOverdueAt = adapter.getOldestOverdueAt.bind(adapter);
    // Fails only once the job the tick waits for has ended: after its passes.
    vi.spyOn(adapter, "getOldestOverdueAt").mockImplementation(async (queueName) => {
      if (jobDone) throw failure;
      return getOldestOverdueAt(queueName);
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const engine = onDemand(adapter, { tickClaimMarginMs: 50 });
    await engine.addJob("tick/slow", {});

    const tick = engine.tick({ budgetMs: 100 }).catch((rejection: unknown) => rejection);
    await vi.advanceTimersByTimeAsync(500);
    const error = (await tick) as TickError;

    expect(error).toBeInstanceOf(TickError);
    expect(error.errors).toStrictEqual([failure]);
    expect(error.partial.jobs.completed).toBe(1);
    expect(error.partial.hasMore).toBe(false);
  });

  it("logs every error it collected, once, before it rejects", async () => {
    vi.useFakeTimers();
    const lagFailure = new Error("lag check failed");
    const passFailure = new Error("sweep failed");
    const overdueFailure = new Error("overdue query failed");
    const adapter = new InMemoryAdapter();
    vi.spyOn(adapter, "getOldestOverdueAt")
      // The check for lag, which also uses up the budget: the pass claims nothing.
      .mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 60_000);
        return Promise.reject(lagFailure);
      })
      // The query that fills `hasMore`.
      .mockRejectedValueOnce(overdueFailure);
    vi.spyOn(adapter, "cleanupExpiredLocks").mockRejectedValueOnce(passFailure);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const engine = onDemand(adapter, { onEvent: () => {} });

    const error = (await engine
      .tick({ budgetMs: 10_000 })
      .catch((rejection: unknown) => rejection)) as TickError;

    expect(error.errors).toStrictEqual([lagFailure, passFailure, overdueFailure]);
    for (const failure of [lagFailure, passFailure, overdueFailure]) {
      expect(logged.mock.calls.filter((call) => call.includes(failure))).toHaveLength(1);
    }
  });

  it("runs again after a tick that was rejected", async () => {
    registerJob("tick/run");
    const adapter = new InMemoryAdapter();
    vi.spyOn(adapter, "releaseStaleJobs").mockRejectedValueOnce(new Error("db down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const engine = onDemand(adapter);
    await expect(engine.tick()).rejects.toBeInstanceOf(TickError);
    await engine.addJob("tick/run", {});

    const result = await engine.tick();

    expect(result.skipped).toBe(false);
    expect(result.jobs.completed).toBe(1);
  });
});

describe("Engine tick yield", () => {
  const yieldLine = (key: string) => `Yielding before step '${key}': tick budget spent`;

  const yieldLines = async (adapter: InMemoryAdapter, jobId: string) =>
    (await adapter.getJobLogs(jobId))
      .map((log) => log.message)
      .filter((message) => message.startsWith("Yielding"));

  const stepNames = async (adapter: InMemoryAdapter, jobId: string) =>
    (await adapter.getJobSteps(jobId)).map((step) => step.name);

  /** A job of two steps: "a" lasts 150 ms, enough to spend a budget of 100, and "b" is instant. */
  function registerTwoStepJob(event: string) {
    const calls = { a: 0, b: 0 };
    registerJob(event, async ({ step }) => {
      await step.run("a", async () => {
        calls.a++;
        await sleep(150);
      });
      await step.run("b", () => {
        calls.b++;
      });
      return {};
    });
    return calls;
  }

  it("suspends a job at the next step once the budget is spent, and resumes it on the next tick with replay", async () => {
    vi.useFakeTimers();
    const calls = registerTwoStepJob("tick/steps");
    const adapter = new InMemoryAdapter();
    const engine = onDemand(adapter, { tickClaimMarginMs: 10 });
    const jobId = await engine.addJob("tick/steps", {});

    const first = engine.tick({ budgetMs: 100 });
    await vi.advanceTimersByTimeAsync(1000);

    expect((await first).jobs).toStrictEqual({ completed: 0, failed: 0, suspended: 1 });
    expect(calls).toStrictEqual({ a: 1, b: 0 });
    expect(await adapter.getJob(jobId)).toMatchObject({ status: "delayed", attempts: 0 });
    expect(await stepNames(adapter, jobId)).toStrictEqual(["a"]);

    const second = engine.tick();
    await vi.advanceTimersByTimeAsync(1000);

    expect((await second).jobs).toStrictEqual({ completed: 1, failed: 0, suspended: 0 });
    expect(calls).toStrictEqual({ a: 1, b: 1 });
    expect(await adapter.getJob(jobId)).toMatchObject({ status: "completed", attempts: 1 });
  });

  it("reports work left when all that remains is a job that yielded", async () => {
    vi.useFakeTimers();
    registerTwoStepJob("tick/steps");
    const adapter = new InMemoryAdapter();
    const engine = onDemand(adapter, { tickClaimMarginMs: 10 });
    const jobId = await engine.addJob("tick/steps", {});

    const tick = engine.tick({ budgetMs: 100 });
    await vi.advanceTimersByTimeAsync(1000);
    const result = await tick;

    expect((await adapter.getJob(jobId))?.status).toBe("delayed"); // nothing is pending
    expect(result.budgetExhausted).toBe(true);
    expect(result.hasMore).toBe(true);
  });

  it.each<[string, string, (ctx: FunctionContext) => Promise<unknown>]>([
    ["step.run", "b", ({ step }) => step.run("b", () => 1)],
    ["step.sleep", "nap", ({ step }) => step.sleep("nap", 60_000)],
    ["step.sleep of 0 ms", "nap", ({ step }) => step.sleep("nap", 0)],
    [
      "step.sleepUntil",
      "alarm",
      ({ step }) => step.sleepUntil("alarm", new Date(Date.now() + 60_000)),
    ],
    ["step.sleepUntil a past date", "alarm", ({ step }) => step.sleepUntil("alarm", new Date(0))],
    [
      "step.sendEvent",
      "sendEvent:tick/child",
      ({ step }) => step.sendEvent("tick/child", { name: "tick/child", data: {} }),
    ],
  ])("yields before a new %s, recording and doing nothing", async (_kind, key, call) => {
    vi.useFakeTimers();
    let wentOn = false;
    registerJob("tick/child");
    registerJob("tick/parent", async (ctx) => {
      await ctx.step.run("a", () => sleep(150));
      await call(ctx);
      wentOn = true;
      return {};
    });
    const adapter = new InMemoryAdapter();
    const engine = onDemand(adapter, { tickClaimMarginMs: 10 });
    const jobId = await engine.addJob("tick/parent", {});
    const startedAt = Date.now();

    const tick = engine.tick({ budgetMs: 100 });
    await vi.advanceTimersByTimeAsync(1000);

    expect((await tick).jobs).toStrictEqual({ completed: 0, failed: 0, suspended: 1 });
    expect(wentOn).toBe(false);
    expect(await stepNames(adapter, jobId)).toStrictEqual(["a"]);
    expect(await adapter.listJobs(QUEUE_NAME)).toHaveLength(1); // no child was enqueued
    // Due again at once: the wake time is the moment it yielded.
    expect((await adapter.getJob(jobId))?.delayUntil).toStrictEqual(new Date(startedAt + 150));
    expect(await adapter.getJobLogs(jobId)).toContainEqual(
      expect.objectContaining({ message: yieldLine(key), system: true }),
    );
  });

  it("a replayed step never yields", async () => {
    vi.useFakeTimers();
    const calls = { a: 0, b: 0 };
    let flakyFails = true;
    const alarm = new Date(Date.now() + 5000);
    registerJob("tick/child");
    registerJob("tick/replay", async ({ step }) => {
      // Fails until the last runs: when it completes there, the replays follow a new step, past
      // which the run is allowed to yield.
      await step
        .run("flaky", () => {
          if (flakyFails) throw new Error("flaky");
        })
        .catch(() => {});
      await step.run("a", () => {
        calls.a++;
      });
      await step.sendEvent("tick/child", { name: "tick/child", data: {} });
      await step.sleep("nap", 1000);
      await step.sleepUntil("alarm", alarm);
      await step.run("b", () => {
        calls.b++;
      });
      return {};
    });
    const adapter = new InMemoryAdapter();
    const engine = onDemand(adapter, { tickClaimMarginMs: 10 });
    const jobId = await engine.addJob("tick/replay", {});
    const runTick = async (budgetMs?: number) => {
      const tick = engine.tick({ budgetMs });
      await vi.advanceTimersByTimeAsync(1000);
      return await tick;
    };
    await runTick(); // suspends on "nap"
    await runTick(); // suspends on "alarm"
    await vi.advanceTimersByTimeAsync(5000);
    // The next run of the job reaches its first step with the budget already spent.
    flakyFails = false;
    const getJobSteps = adapter.getJobSteps.bind(adapter);
    vi.spyOn(adapter, "getJobSteps").mockImplementationOnce(async (id) => {
      await sleep(150);
      return getJobSteps(id);
    });

    const late = await runTick(100);

    expect(late.jobs).toStrictEqual({ completed: 0, failed: 0, suspended: 1 });
    expect(await yieldLines(adapter, jobId)).toStrictEqual([yieldLine("b")]);
    expect(calls).toStrictEqual({ a: 1, b: 0 });
    expect(await adapter.listJobs(QUEUE_NAME)).toHaveLength(2); // the one child, sent once

    expect((await runTick()).jobs.completed).toBe(1);
    expect(calls).toStrictEqual({ a: 1, b: 1 });
  });

  it("standalone never yields", async () => {
    const shouldYield: boolean[] = [];
    registerJob("tick/steps", async ({ step }) => {
      await step.run("a", () => shouldYield.push(dispatcherOf(engine).shouldYield()));
      await step.run("b", () => shouldYield.push(dispatcherOf(engine).shouldYield()));
      return {};
    });
    const adapter = new InMemoryAdapter();
    const engine = buildEngine(adapter);
    await engine.start();

    const jobId = await engine.addJob("tick/steps", {});
    await vi.waitFor(async () => {
      expect((await adapter.getJob(jobId))?.status).toBe("completed");
    });

    expect(shouldYield).toStrictEqual([false, false]);
    expect((await adapter.getJob(jobId))?.attempts).toBe(1);
    expect(await yieldLines(adapter, jobId)).toStrictEqual([]);
  });

  it("clears the deadline when the tick ends, also when it rejects", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const adapter = new InMemoryAdapter();
    const engine = onDemand(adapter);
    /** Whether jobs would be told to yield, long after the budget of the tick just ended. */
    const yieldsLater = async () => {
      await vi.advanceTimersByTimeAsync(1000);
      return dispatcherOf(engine).shouldYield();
    };

    await engine.tick({ budgetMs: 100 });
    expect(await yieldsLater()).toBe(false);

    vi.spyOn(adapter, "releaseStaleJobs").mockRejectedValueOnce(new Error("db down"));
    await expect(engine.tick({ budgetMs: 100 })).rejects.toBeInstanceOf(TickError);
    expect(await yieldsLater()).toBe(false);

    // A rejection that leaves the tick halfway, with no result to report.
    const failure = new Error("boom");
    vi.spyOn(engine, "runPass").mockRejectedValueOnce(failure);
    await expect(engine.tick({ budgetMs: 100 })).rejects.toBe(failure);
    expect(await yieldsLater()).toBe(false);
  });

  it.each([
    ["returns", () => {}],
    [
      "throws something else",
      () => {
        throw new Error("wrapped");
      },
    ],
  ])("suspends a job whose handler catches the yield and %s", async (_then, goOn) => {
    vi.useFakeTimers();
    let ran = 0;
    registerJob("tick/swallow", async ({ step }) => {
      await step.run("a", () => sleep(150));
      try {
        await step.run("b", () => {
          ran++;
        });
      } catch {
        goOn();
      }
      return {};
    });
    const adapter = new InMemoryAdapter();
    const engine = onDemand(adapter, { tickClaimMarginMs: 10 });
    // One attempt only: taken for a failure, the job would be dead-lettered.
    const jobId = await engine.addJob("tick/swallow", {}, { maxAttempts: 1 });

    const first = engine.tick({ budgetMs: 100 });
    await vi.advanceTimersByTimeAsync(1000);

    expect((await first).jobs).toStrictEqual({ completed: 0, failed: 0, suspended: 1 });
    expect(ran).toBe(0);
    expect(await adapter.getJob(jobId)).toMatchObject({ status: "delayed", attempts: 0 });
    expect(await stepNames(adapter, jobId)).toStrictEqual(["a"]);

    const second = engine.tick();
    await vi.advanceTimersByTimeAsync(1000);

    expect((await second).jobs).toStrictEqual({ completed: 1, failed: 0, suspended: 0 });
    expect(ran).toBe(1);
  });

  it("never yields inside a step.run callback: the step completes and the next one yields", async () => {
    vi.useFakeTimers();
    const calls = { outer: 0, inner: 0, next: 0 };
    registerJob("tick/child");
    registerJob("tick/nested", async ({ step }) => {
      await step.run("outer", async () => {
        calls.outer++;
        await sleep(150);
        await step.run("inner", () => {
          calls.inner++;
        });
        // Still inside "outer" now that "inner" is over.
        await step.sendEvent("tick/child", { name: "tick/child", data: {} });
      });
      await step.run("next", () => {
        calls.next++;
      });
      return {};
    });
    const adapter = new InMemoryAdapter();
    const engine = onDemand(adapter, { tickClaimMarginMs: 10 });
    const jobId = await engine.addJob("tick/nested", {});
    const steps = async () =>
      (await adapter.getJobSteps(jobId)).map((step) => `${step.name} ${step.status}`);

    const first = engine.tick({ budgetMs: 100 });
    await vi.advanceTimersByTimeAsync(1000);

    expect((await first).jobs).toStrictEqual({ completed: 0, failed: 0, suspended: 1 });
    expect(calls).toStrictEqual({ outer: 1, inner: 1, next: 0 });
    expect(await steps()).toStrictEqual([
      "outer completed",
      "inner completed",
      "sendEvent:tick/child completed",
    ]);
    expect(await yieldLines(adapter, jobId)).toStrictEqual([yieldLine("next")]);

    const second = engine.tick();
    await vi.advanceTimersByTimeAsync(1000);

    expect((await second).jobs.completed).toBe(2); // the job and the child it sent
    expect(calls).toStrictEqual({ outer: 1, inner: 1, next: 1 });
    expect(await adapter.listJobs(QUEUE_NAME)).toHaveLength(2);
  });

  it.each([
    [
      "throws",
      () => {
        vi.setSystemTime(Date.now() + 150);
        throw new Error("flaky");
      },
    ],
    [
      "rejects",
      async () => {
        await sleep(150);
        throw new Error("flaky");
      },
    ],
  ])("yields again after a step.run callback that %s", async (_how, flaky) => {
    vi.useFakeTimers();
    let wentOn = false;
    registerJob("tick/flaky", async ({ step }) => {
      await step.run("a", () => 1);
      await step.run("flaky", flaky).catch(() => {});
      await step.run("next", () => {
        wentOn = true;
      });
      return {};
    });
    const engine = onDemand(new InMemoryAdapter(), { tickClaimMarginMs: 10 });
    await engine.addJob("tick/flaky", {});

    const tick = engine.tick({ budgetMs: 100 });
    await vi.advanceTimersByTimeAsync(1000);

    expect((await tick).jobs.suspended).toBe(1);
    expect(wentOn).toBe(false);
  });

  it("completes a step in every tick although the code before the steps outlasts the budget", async () => {
    vi.useFakeTimers();
    const ran: string[] = [];
    registerJob("tick/slow-start", async ({ step }) => {
      await sleep(150); // outside any step: spent again on every run
      for (const name of ["a", "b", "c"]) {
        await step.run(name, () => {
          ran.push(name);
        });
      }
      return {};
    });
    const adapter = new InMemoryAdapter();
    const engine = onDemand(adapter, { tickClaimMarginMs: 10 });
    const jobId = await engine.addJob("tick/slow-start", {}, { maxAttempts: 1 });
    const runTick = async () => {
      const tick = engine.tick({ budgetMs: 100 });
      await vi.advanceTimersByTimeAsync(1000);
      return { jobs: (await tick).jobs, ran: [...ran] };
    };
    const suspendedOnce = { completed: 0, failed: 0, suspended: 1 };

    expect(await runTick()).toStrictEqual({ jobs: suspendedOnce, ran: ["a"] });
    expect(await runTick()).toStrictEqual({ jobs: suspendedOnce, ran: ["a", "b"] });
    expect(await runTick()).toStrictEqual({
      jobs: { completed: 1, failed: 0, suspended: 0 },
      ran: ["a", "b", "c"],
    });
    expect(await adapter.getJob(jobId)).toMatchObject({ status: "completed", attempts: 1 });
  });

  // Neither leaves anything for a later run to replay: yielding right after would repeat forever.
  it.each<[string, (ctx: FunctionContext) => Promise<unknown>]>([
    [
      "a step that fails",
      ({ step }) =>
        step
          .run("flaky", () => {
            throw new Error("flaky");
          })
          .catch(() => {}),
    ],
    ["a sleep of 0 ms", ({ step }) => step.sleep("nap", 0)],
  ])("does not count %s as the step a run completes before it yields", async (_what, first) => {
    vi.useFakeTimers();
    let ran = 0;
    registerJob("tick/no-progress", async (ctx) => {
      await sleep(150);
      await first(ctx);
      await ctx.step.run("next", () => {
        ran++;
      });
      return {};
    });
    const engine = onDemand(new InMemoryAdapter(), { tickClaimMarginMs: 10 });
    await engine.addJob("tick/no-progress", {});

    const tick = engine.tick({ budgetMs: 100 });
    await vi.advanceTimersByTimeAsync(1000);

    expect((await tick).jobs).toStrictEqual({ completed: 1, failed: 0, suspended: 0 });
    expect(ran).toBe(1);
  });

  it("counts a sent event as a completed step", async () => {
    vi.useFakeTimers();
    let ran = 0;
    registerJob("tick/child");
    registerJob("tick/send-first", async ({ step }) => {
      await sleep(150);
      await step.sendEvent("tick/child", { name: "tick/child", data: {} });
      await step.run("next", () => {
        ran++;
      });
      return {};
    });
    const engine = onDemand(new InMemoryAdapter(), { tickClaimMarginMs: 10 });
    await engine.addJob("tick/send-first", {});

    const tick = engine.tick({ budgetMs: 100 });
    await vi.advanceTimersByTimeAsync(1000);

    expect((await tick).jobs.suspended).toBe(1);
    expect(ran).toBe(0);
  });

  it("lets timers fire while a handler keeps retrying a step after a yield", async () => {
    vi.useFakeTimers();
    let ran = 0;
    let failures = 0;
    let failuresWhenTheTimerFired: number | undefined;
    registerJob("tick/retry", async ({ step }) => {
      await step.run("a", () => sleep(150));
      setTimeout(() => {
        failuresWhenTheTimerFired = failures;
      }, 0);
      while (failures < 50) {
        try {
          await step.run("b", () => {
            ran++;
          });
          break;
        } catch {
          failures++;
        }
      }
      return {};
    });
    const engine = onDemand(new InMemoryAdapter(), { tickClaimMarginMs: 10 });
    await engine.addJob("tick/retry", {});

    const tick = engine.tick({ budgetMs: 100 });
    await vi.advanceTimersByTimeAsync(1000);

    expect((await tick).jobs).toStrictEqual({ completed: 0, failed: 0, suspended: 1 });
    expect(failures).toBe(50);
    expect(ran).toBe(0);
    expect(failuresWhenTheTimerFired).toBeLessThan(50);
  });

  it("a skipped tick leaves the deadline of the running one alone", async () => {
    vi.useFakeTimers();
    const calls = registerTwoStepJob("tick/steps");
    const engine = onDemand(new InMemoryAdapter(), { tickClaimMarginMs: 10 });
    await engine.addJob("tick/steps", {});

    const first = engine.tick({ budgetMs: 100 });
    await vi.advanceTimersByTimeAsync(50);
    const second = await engine.tick({ budgetMs: 60_000 });
    await vi.advanceTimersByTimeAsync(1000);

    expect(second.skipped).toBe(true);
    expect((await first).jobs.suspended).toBe(1);
    expect(calls).toStrictEqual({ a: 1, b: 0 });
  });
});

describe("Engine shutdown in on-demand", () => {
  it("shuts down an engine that never ticked", async () => {
    const adapter = new InMemoryAdapter();
    const engine = onDemand(adapter);
    await engine.start();

    await engine.gracefullyShutdown();

    expect(adapter.isConnected()).toBe(false);
  });

  it("waits for the tick under way before disconnecting", async () => {
    vi.useFakeTimers();
    const adapter = new InMemoryAdapter();
    const engine = onDemand(adapter);
    await engine.start();
    const blocked = deferred();
    vi.spyOn(adapter, "getReadyDelayedJobs").mockImplementation(async () => {
      await blocked.promise;
      return [];
    });
    const disconnect = vi.spyOn(adapter, "disconnect");

    const tick = engine.tick();
    await vi.advanceTimersByTimeAsync(0);
    const shutdown = engine.gracefullyShutdown();
    await vi.advanceTimersByTimeAsync(1000);
    const disconnectsDuringTheTick = disconnect.mock.calls.length;
    blocked.resolve();
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([tick, shutdown]);

    expect(disconnectsDuringTheTick).toBe(0);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it("ends the tick under way, which claims nothing more and waits for its jobs", async () => {
    vi.useFakeTimers();
    const job = registerBlockedJob("tick/blocked");
    const adapter = new InMemoryAdapter();
    const engine = onDemand(adapter);
    await engine.addJob("tick/blocked", {});

    const tick = engine.tick();
    await vi.advanceTimersByTimeAsync(0);
    const shutdown = engine.gracefullyShutdown();
    const dequeue = vi.spyOn(adapter, "dequeueJob");
    await vi.advanceTimersByTimeAsync(1000);
    job.release();
    await vi.advanceTimersByTimeAsync(1000);
    const [result] = await Promise.all([tick, shutdown]);

    expect(dequeue).not.toHaveBeenCalled();
    expect(result).toStrictEqual({ ...nothingDone, jobs: { ...nothingDone.jobs, completed: 1 } });
    expect(adapter.isConnected()).toBe(false);
  });

  it.each(["standalone", "on-demand"] as const)(
    "waits for a start in progress and disconnects what it connected (%s)",
    async (mode) => {
      vi.useFakeTimers();
      const adapter = new InMemoryAdapter();
      const connect = slowConnect(adapter);
      const disconnect = vi.spyOn(adapter, "disconnect");
      const engine = buildEngine(adapter, { mode });
      const starting = engine.start();
      let shutDown = false;

      const shutdown = engine.gracefullyShutdown().then(() => {
        shutDown = true;
      });
      await vi.advanceTimersByTimeAsync(1000);
      const shutDownWhileConnecting = shutDown;
      connect.release();
      await vi.advanceTimersByTimeAsync(1000);
      await Promise.all([starting, shutdown]);

      expect(shutDownWhileConnecting).toBe(false);
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(adapter.isConnected()).toBe(false);
    },
  );

  it("shuts down although the start it waited for failed", async () => {
    vi.useFakeTimers();
    const adapter = new InMemoryAdapter();
    const blocked = deferred();
    const failure = new Error("db down");
    vi.spyOn(adapter, "connect").mockImplementation(async () => {
      await blocked.promise;
      throw failure;
    });
    const engine = onDemand(adapter);
    const starting = engine.start().catch((rejection: unknown) => rejection);

    const shutdown = engine.gracefullyShutdown();
    await vi.advanceTimersByTimeAsync(1000);
    blocked.resolve();
    await vi.advanceTimersByTimeAsync(1000);

    await expect(shutdown).resolves.toBeUndefined();
    expect(await starting).toBe(failure);
  });

  it("rejects an addJob() that was still starting the engine when the shutdown came", async () => {
    vi.useFakeTimers();
    registerJob("tick/run");
    const adapter = new InMemoryAdapter();
    const connect = slowConnect(adapter);
    const enqueue = vi.spyOn(adapter, "enqueueJob");
    const engine = onDemand(adapter);
    const added = engine.addJob("tick/run", {}).catch((rejection: unknown) => rejection);

    const shutdown = engine.gracefullyShutdown();
    await vi.advanceTimersByTimeAsync(1000);
    connect.release();
    await vi.advanceTimersByTimeAsync(1000);
    await shutdown;

    expect(await added).toStrictEqual(new Error("The engine has been shut down"));
    expect(enqueue).not.toHaveBeenCalled();
    expect(adapter.isConnected()).toBe(false);
  });

  it.each(["standalone", "on-demand"] as const)(
    "accepts an addJob() from a handler while it shuts down (%s)",
    async (mode) => {
      const handler = deferred();
      const started = deferred();
      registerJob("tick/child");
      registerJob("tick/parent", async () => {
        started.resolve();
        await handler.promise;
        await engine.addJob("tick/child", {});
        return {};
      });
      const adapter = new InMemoryAdapter();
      const engine = buildEngine(adapter, { mode });
      await engine.start();
      const parentId = await engine.addJob("tick/parent", {});
      const tick = mode === "on-demand" ? engine.tick() : undefined;
      await started.promise;

      const shutdown = engine.gracefullyShutdown();
      handler.resolve();
      await Promise.all([shutdown, tick]);

      expect((await adapter.getJob(parentId))?.status).toBe("completed");
      const jobs = await adapter.listJobs(QUEUE_NAME);
      expect(jobs.find((job) => job.code === "tick/child")?.status).toBe("pending");
    },
  );

  it.each(["standalone", "on-demand"] as const)(
    "accepts an addJob() on a started engine asked for as the shutdown comes (%s)",
    async (mode) => {
      registerJob("tick/run");
      const adapter = new InMemoryAdapter();
      const engine = buildEngine(adapter, { mode });
      await engine.start();

      const before = engine.addJob("tick/run", {});
      const shutdown = engine.gracefullyShutdown();
      const after = engine.addJob("tick/run", {});
      const jobIds = await Promise.all([before, after]);
      await shutdown;

      expect(new Set(jobIds).size).toBe(2);
    },
  );

  it("accepts an addJob() from a handler that runs before start() has resolved", async () => {
    const handler = deferred();
    const started = deferred();
    const claim = deferred();
    const added = deferred();
    let rejection: unknown;
    registerJob("tick/child");
    registerJob("tick/parent", async () => {
      started.resolve();
      await handler.promise;
      await engine.addJob("tick/child", {}).catch((error: unknown) => {
        rejection = error;
      });
      added.resolve();
      return {};
    });
    const adapter = new InMemoryAdapter();
    // A job left by an earlier run: the first pass of the loop, inside start(), claims it.
    await adapter.enqueueJob(QUEUE_NAME, {
      code: "tick/parent",
      payload: {},
      status: "pending",
      priority: 1,
      attempts: 0,
      maxAttempts: 1,
    });
    const dequeue = adapter.dequeueJob.bind(adapter);
    let looks = 0;
    vi.spyOn(adapter, "dequeueJob").mockImplementation(async (queueName, consumerName) => {
      if (++looks === 2) await claim.promise; // holds that first pass, hence start()
      return dequeue(queueName, consumerName);
    });
    const engine = buildEngine(adapter);
    const starting = engine.start();
    await started.promise;

    const shutdown = engine.gracefullyShutdown();
    handler.resolve();
    await added.promise;
    claim.resolve();
    await Promise.all([starting, shutdown]);

    expect(rejection).toBeUndefined();
  });

  it.each(["standalone", "on-demand"] as const)(
    "does not start an engine for an addJob() asked for after a shutdown (%s)",
    async (mode) => {
      registerJob("tick/run");
      const adapter = new InMemoryAdapter();
      const engine = buildEngine(adapter, { mode });
      await engine.gracefullyShutdown();
      const connect = vi.spyOn(adapter, "connect");

      await expect(engine.addJob("tick/run", {})).rejects.toThrow("The engine has been shut down");

      expect(connect).not.toHaveBeenCalled();
    },
  );

  it("does nothing on a tick asked for after a shutdown, and does not connect again", async () => {
    const adapter = new InMemoryAdapter();
    const engine = onDemand(adapter);
    await engine.gracefullyShutdown();
    const connect = vi.spyOn(adapter, "connect");
    const runPass = vi.spyOn(engine, "runPass");

    const result = await engine.tick();

    expect(result).toStrictEqual(nothingDone);
    expect(connect).not.toHaveBeenCalled();
    expect(runPass).not.toHaveBeenCalled();
  });
});
