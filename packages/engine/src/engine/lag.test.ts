import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { EnqueueJobInput } from "../database/types.js";
import {
  Engine,
  type EngineEvent,
  type EngineOptions,
  InMemoryAdapter,
  JobRegistry,
  TickError,
} from "../index.js";

const QUEUE_NAME = "default";
const LAG_MS = 10_000;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function registerJob(event: string) {
  JobRegistry.register({ name: event, event, func: async () => Promise.resolve({}) });
}

const jobInput = (overrides: Partial<EnqueueJobInput> = {}): EnqueueJobInput => ({
  code: "lag/run",
  payload: {},
  status: "pending",
  priority: 1,
  attempts: 0,
  maxAttempts: 3,
  ...overrides,
});

const engines: Engine[] = [];

function buildEngine(adapter: InMemoryAdapter, options: Partial<EngineOptions> = {}) {
  const onEvent = vi.fn<(event: EngineEvent) => void>();
  const engine = new Engine({
    databaseAdapter: adapter,
    lagWarningMs: LAG_MS,
    onEvent,
    ...options,
  });
  engines.push(engine);
  return { engine, onEvent };
}

const onDemand = (adapter: InMemoryAdapter, options: Partial<EngineOptions> = {}) =>
  buildEngine(adapter, { mode: "on-demand", ...options });

const standalone = (adapter: InMemoryAdapter, options: Partial<EngineOptions> = {}) =>
  buildEngine(adapter, { mode: "standalone", ...options });

/** Runs a tick to its end: the pauses between its passes are on the fake clock. */
async function runTick(engine: Engine) {
  const tick = engine.tick();
  const settled = tick.catch(() => {}); // a rejection is for the caller, once the time has passed
  await vi.advanceTimersByTimeAsync(1000);
  await settled;
  return tick;
}

async function shutDown(engine: Engine) {
  const shutdown = engine.gracefullyShutdown();
  await vi.advanceTimersByTimeAsync(1000);
  await shutdown;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2024-01-01T00:00:00.000Z"));
  registerJob("lag/run");
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(engines.splice(0).map((engine) => engine.gracefullyShutdown()));
  JobRegistry.cleanUp();
  vi.restoreAllMocks();
});

describe("lagWarningMs", () => {
  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1])(
    "cannot be %s",
    (lagWarningMs) => {
      expect(() => onDemand(new InMemoryAdapter(), { lagWarningMs })).toThrow(
        `lagWarningMs must be a finite number of milliseconds, greater than zero: got ${lagWarningMs}`,
      );
    },
  );

  it("is five minutes by default", async () => {
    const adapter = new InMemoryAdapter();
    const { engine, onEvent } = onDemand(adapter, { lagWarningMs: undefined });
    await engine.start();
    /** Whether a tick reports a job that has been waiting for `age` milliseconds. */
    const reportsAJobWaitingFor = async (age: number) => {
      await adapter.enqueueJob(QUEUE_NAME, jobInput());
      vi.setSystemTime(Date.now() + age);
      onEvent.mockClear();
      await runTick(engine);
      return onEvent.mock.calls.length > 0;
    };

    expect(await reportsAJobWaitingFor(5 * 60_000)).toBe(false);
    expect(await reportsAJobWaitingFor(5 * 60_000 + 1)).toBe(true);
  });
});

describe("Engine lag on a tick", () => {
  it("a tick emits engine.lag for a job that has been claimable longer than lagWarningMs", async () => {
    const adapter = new InMemoryAdapter();
    const { engine, onEvent } = onDemand(adapter);
    await engine.start();
    const job = await adapter.enqueueJob(QUEUE_NAME, jobInput());
    vi.setSystemTime(Date.now() + LAG_MS + 1);

    const result = await runTick(engine);

    expect(onEvent).toHaveBeenCalledExactlyOnceWith({
      type: "engine.lag",
      queue: QUEUE_NAME,
      ageMs: LAG_MS + 1,
      oldestAt: job.createdAt,
    });
    expect(result.jobs.completed).toBe(1); // reported before the tick ran it
  });

  it("a tick emits engine.lag for an overdue delayed job", async () => {
    const adapter = new InMemoryAdapter();
    const { engine, onEvent } = onDemand(adapter);
    await engine.start();
    const delayUntil = new Date(Date.now() + 1000);
    await adapter.enqueueJob(QUEUE_NAME, jobInput({ delayUntil }));
    vi.setSystemTime(delayUntil.getTime() + LAG_MS + 1);

    await runTick(engine);

    expect(onEvent).toHaveBeenCalledExactlyOnceWith({
      type: "engine.lag",
      queue: QUEUE_NAME,
      ageMs: LAG_MS + 1,
      oldestAt: delayUntil,
    });
  });

  it("emits nothing below the threshold", async () => {
    const adapter = new InMemoryAdapter();
    const { engine, onEvent } = onDemand(adapter);
    await engine.start();
    await adapter.enqueueJob(QUEUE_NAME, jobInput());
    // Created long ago, due only an hour from now.
    await adapter.enqueueJob(
      QUEUE_NAME,
      jobInput({ delayUntil: new Date(Date.now() + 60 * 60_000) }),
    );
    vi.setSystemTime(Date.now() + LAG_MS); // as old as the threshold, not older

    const result = await runTick(engine);

    expect(onEvent).not.toHaveBeenCalled();
    expect(result.jobs.completed).toBe(1);
  });

  it("emits one event for each queue that lags", async () => {
    const adapter = new InMemoryAdapter();
    const queues = ["first", "second", "third"].map((name, priority) => ({
      name,
      concurrency: 1,
      priority,
    }));
    const { engine, onEvent } = onDemand(adapter, { queues });
    await engine.start();
    await adapter.enqueueJob("first", jobInput());
    await adapter.enqueueJob("first", jobInput());
    await adapter.enqueueJob("third", jobInput());
    vi.setSystemTime(Date.now() + LAG_MS + 1);
    await adapter.enqueueJob("second", jobInput());

    await runTick(engine);

    expect(onEvent.mock.calls.map(([event]) => event)).toStrictEqual([
      expect.objectContaining({ type: "engine.lag", queue: "first" }),
      expect.objectContaining({ type: "engine.lag", queue: "third" }),
    ]);
  });

  it("a tick checks once, however many passes it makes", async () => {
    const adapter = new InMemoryAdapter();
    const { engine } = onDemand(adapter);
    await engine.start();
    await adapter.enqueueJob(QUEUE_NAME, jobInput());
    const check = vi.spyOn(adapter, "getOldestOverdueAt");
    const passes = vi.spyOn(engine, "runPass");

    await runTick(engine);

    expect(passes.mock.calls.length).toBeGreaterThan(1);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("a tick that cannot check rejects with TickError and still does its work", async () => {
    const adapter = new InMemoryAdapter();
    const { engine } = onDemand(adapter);
    await engine.start();
    await adapter.enqueueJob(QUEUE_NAME, jobInput());
    const failure = new Error("db down");
    vi.spyOn(adapter, "getOldestOverdueAt").mockRejectedValue(failure);

    const error = await runTick(engine).catch((rejection: unknown) => rejection);

    expect(error).toBeInstanceOf(TickError);
    expect((error as TickError).errors).toStrictEqual([failure]);
    expect((error as TickError).partial.jobs.completed).toBe(1);
  });

  it("a tick asked for after a shutdown does not check", async () => {
    const adapter = new InMemoryAdapter();
    const { engine } = onDemand(adapter);
    await shutDown(engine);
    const check = vi.spyOn(adapter, "getOldestOverdueAt");

    await runTick(engine);

    expect(check).not.toHaveBeenCalled();
  });
});

describe("Engine lag on addJob()", () => {
  it("addJob() in on-demand emits engine.lag when older work is overdue, at most once per lagWarningMs", async () => {
    const adapter = new InMemoryAdapter();
    const { engine, onEvent } = onDemand(adapter);
    // Left by an earlier run: no wake-up has come for it since.
    const old = await adapter.enqueueJob(QUEUE_NAME, jobInput());
    vi.setSystemTime(Date.now() + LAG_MS + 1);
    const check = vi.spyOn(adapter, "getOldestOverdueAt");

    for (let i = 0; i < 3; i++) await engine.addJob("lag/run", {});

    expect(onEvent).toHaveBeenCalledExactlyOnceWith({
      type: "engine.lag",
      queue: QUEUE_NAME,
      ageMs: LAG_MS + 1,
      oldestAt: old.createdAt,
    });
    expect(check).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + LAG_MS - 1);
    await engine.addJob("lag/run", {});
    expect(onEvent).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 1);
    await engine.addJob("lag/run", {});
    expect(onEvent).toHaveBeenCalledTimes(2);
  });

  it("checks once for addJob() calls made at the same time", async () => {
    const adapter = new InMemoryAdapter();
    const { engine } = onDemand(adapter);
    await engine.start();
    const check = vi.spyOn(adapter, "getOldestOverdueAt");

    await Promise.all([engine.addJob("lag/run", {}), engine.addJob("lag/run", {})]);

    expect(check).toHaveBeenCalledTimes(1);
  });

  it("checks after the job has been enqueued", async () => {
    const adapter = new InMemoryAdapter();
    const { engine } = onDemand(adapter);
    let storedAtCheck: number | undefined;
    vi.spyOn(adapter, "getOldestOverdueAt").mockImplementation(async (queueName) => {
      storedAtCheck = await adapter.countJobs(queueName);
      return null;
    });

    await engine.addJob("lag/run", {});

    expect(storedAtCheck).toBe(1);
  });

  it("does not check for a job that could not be enqueued", async () => {
    const adapter = new InMemoryAdapter();
    const { engine } = onDemand(adapter);
    const failure = new Error("db down");
    vi.spyOn(adapter, "enqueueJob").mockRejectedValueOnce(failure);
    const check = vi.spyOn(adapter, "getOldestOverdueAt");

    await expect(engine.addJob("lag/run", {})).rejects.toBe(failure);
    expect(check).not.toHaveBeenCalled();

    await engine.addJob("lag/run", {});
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("addJob() still resolves when the lag check fails", async () => {
    const adapter = new InMemoryAdapter();
    const { engine, onEvent } = onDemand(adapter);
    const failure = new Error("db down");
    const check = vi.spyOn(adapter, "getOldestOverdueAt").mockRejectedValue(failure);
    const logged = vi.spyOn(console, "warn").mockImplementation(() => {});

    const jobId = await engine.addJob("lag/run", {});

    expect(await adapter.getJob(jobId)).not.toBeNull();
    expect(check).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith(expect.any(String), "Could not check for lag:", failure);
    expect(onEvent).not.toHaveBeenCalled();
    // A check that failed is not repeated on the next enqueue either.
    await engine.addJob("lag/run", {});
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("does not check for an addJob() made while the engine shuts down", async () => {
    const handler = deferred();
    const started = deferred();
    JobRegistry.register({
      name: "lag/parent",
      event: "lag/parent",
      func: async () => {
        started.resolve();
        await handler.promise;
        await engine.addJob("lag/run", {});
        return {};
      },
    });
    const adapter = new InMemoryAdapter();
    const { engine } = onDemand(adapter);
    await engine.start();
    await adapter.enqueueJob(QUEUE_NAME, jobInput({ code: "lag/parent" }));
    const tick = engine.tick();
    await started.promise;
    const shutdown = engine.gracefullyShutdown();
    const check = vi.spyOn(adapter, "getOldestOverdueAt");

    handler.resolve();
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([tick, shutdown]);

    expect(await adapter.listJobs(QUEUE_NAME)).toHaveLength(2); // the child was enqueued
    expect(check).not.toHaveBeenCalled();
  });

  it("addJob() in standalone does not run the check", async () => {
    const adapter = new InMemoryAdapter();
    const { engine } = standalone(adapter);
    await engine.start();
    const check = vi.spyOn(adapter, "getOldestOverdueAt");

    await engine.addJob("lag/run", {});

    expect(check).not.toHaveBeenCalled();
  });
});

describe("Engine lag without an onEvent listener", () => {
  const unheard = { onEvent: undefined };

  /** An adapter holding a job overdue for longer than the threshold. */
  async function lagging() {
    const adapter = new InMemoryAdapter();
    await adapter.enqueueJob(QUEUE_NAME, jobInput());
    vi.setSystemTime(Date.now() + LAG_MS + 1);
    return { adapter, check: vi.spyOn(adapter, "getOldestOverdueAt") };
  }

  it("a tick does not look for lag", async () => {
    const { adapter, check } = await lagging();
    const { engine } = onDemand(adapter, unheard);

    const result = await runTick(engine);

    expect(result.jobs.completed).toBe(1);
    expect(check).not.toHaveBeenCalled();
  });

  it("addJob() does not look for lag", async () => {
    const { adapter, check } = await lagging();
    const { engine } = onDemand(adapter, unheard);

    await engine.addJob("lag/run", {});

    expect(check).not.toHaveBeenCalled();
  });

  it("the standalone loop does not look for lag", async () => {
    const { adapter, check } = await lagging();
    const { engine } = standalone(adapter, { ...unheard, staleJobsDeadlineMs: 2000 });

    await engine.start();
    await vi.advanceTimersByTimeAsync(2100);

    expect(check).not.toHaveBeenCalled();
  });

  it("a tick still tells whether overdue work is left", async () => {
    JobRegistry.register({
      name: "lag/slow",
      event: "lag/slow",
      func: () => new Promise((resolve) => setTimeout(resolve, 150)),
    });
    const adapter = new InMemoryAdapter();
    const { engine } = onDemand(adapter, {
      ...unheard,
      queues: [{ name: QUEUE_NAME, concurrency: 1, priority: 50 }],
      tickClaimMarginMs: 10,
    });
    await engine.addJob("lag/slow", {});
    await engine.addJob("lag/slow", {});
    const check = vi.spyOn(adapter, "getOldestOverdueAt");

    const tick = engine.tick({ budgetMs: 100 });
    await vi.advanceTimersByTimeAsync(1000);
    const result = await tick;

    expect(result.budgetExhausted).toBe(true);
    expect(result.hasMore).toBe(true);
    expect(check).toHaveBeenCalledTimes(1); // for hasMore alone
  });
});

describe("Engine lag in standalone", () => {
  it("checks at the cadence of the stale sweep, not on every pass", async () => {
    const adapter = new InMemoryAdapter();
    const { engine } = standalone(adapter, { staleJobsDeadlineMs: 2000 });
    const check = vi.spyOn(adapter, "getOldestOverdueAt");
    const passes = vi.spyOn(engine, "runPass");

    await engine.start();
    await vi.advanceTimersByTimeAsync(1900);
    const early = { checks: check.mock.calls.length, passes: passes.mock.calls.length };
    await vi.advanceTimersByTimeAsync(200);

    expect(early.passes).toBeGreaterThan(30);
    expect(early.checks).toBe(1);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("reports what was overdue before the pass takes it", async () => {
    const adapter = new InMemoryAdapter();
    const delayUntil = new Date(Date.now() + 1000);
    await adapter.enqueueJob(QUEUE_NAME, jobInput({ delayUntil }));
    vi.setSystemTime(delayUntil.getTime() + LAG_MS + 1); // as after an outage
    const { engine, onEvent } = standalone(adapter);

    await engine.start();

    expect(onEvent).toHaveBeenCalledExactlyOnceWith({
      type: "engine.lag",
      queue: QUEUE_NAME,
      ageMs: LAG_MS + 1,
      oldestAt: delayUntil,
    });
  });

  it("logs a check that fails and goes on with the pass", async () => {
    const adapter = new InMemoryAdapter();
    const failure = new Error("db down");
    vi.spyOn(adapter, "getOldestOverdueAt").mockRejectedValue(failure);
    const release = vi.spyOn(adapter, "releaseStaleJobs");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { engine } = standalone(adapter);

    await engine.start();

    expect(release).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith(expect.any(String), "Error during engine pass:", failure);
  });
});
