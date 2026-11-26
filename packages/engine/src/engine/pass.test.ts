import { afterEach, describe, expect, it, vi } from "vitest";

import type { FunctionContext } from "../types.js";

import type { Dispatcher } from "./dispatcher.js";
import { InMemoryAdapter } from "../database/in-memory-adapter.js";
import { Engine, type EngineOptions } from "./engine.js";
import { Gate, type PassReport } from "./pass.js";
import { JobRegistry } from "./registry.js";

const QUEUE_NAME = "default";

interface EngineInternals {
  connectAndWire(): Promise<void>;
  dispatcher: Dispatcher;
}

const internals = (engine: Engine) => engine as unknown as EngineInternals;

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
) {
  JobRegistry.register({ name: event, event, func });
}

describe("Gate", () => {
  it("is due when never run, not due before the interval, due after it", () => {
    const gate = new Gate(1000);
    expect(gate.due(5000)).toBe(true);

    gate.mark(5000);
    expect(gate.due(5000)).toBe(false);
    expect(gate.due(5999)).toBe(false);
    expect(gate.due(6000)).toBe(true);
    expect(gate.due(7500)).toBe(true);
  });

  it("is due again after a reset", () => {
    const gate = new Gate(1000);
    gate.mark(5000);
    gate.reset();
    expect(gate.due(5001)).toBe(true);
  });
});

describe("Engine pass", () => {
  const engines: Engine[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(engines.splice(0).map((engine) => engine.gracefullyShutdown()));
    JobRegistry.cleanUp();
    vi.restoreAllMocks();
  });

  function buildEngine(adapter: InMemoryAdapter, options: Partial<EngineOptions> = {}): Engine {
    const engine = new Engine({ databaseAdapter: adapter, ...options });
    engines.push(engine);
    return engine;
  }

  /** An engine with queues, events and workers wired, whose loop is not running. */
  async function wiredEngine(adapter: InMemoryAdapter, options: Partial<EngineOptions> = {}) {
    const engine = buildEngine(adapter, options);
    await internals(engine).connectAndWire();
    return { engine, dispatcher: internals(engine).dispatcher };
  }

  async function delayInThePast(adapter: InMemoryAdapter, jobId: string, queueName = QUEUE_NAME) {
    await adapter.scheduleDelayedJob(queueName, jobId, new Date(Date.now() - 1000));
  }

  /**
   * Two jobs that replace themselves when they run, and a claim that costs a round trip, long
   * enough for a job already running to finish: with two workers one is always free and there is
   * always something to claim.
   */
  async function startRefillingBacklog(engine: Engine, adapter: InMemoryAdapter) {
    let refilling = true;
    let runs = 0;
    registerJob("pass/refill", async () => {
      runs++;
      if (refilling) await engine.addJob("pass/refill", {});
      return {};
    });
    const dequeue = adapter.dequeueJob.bind(adapter);
    vi.spyOn(adapter, "dequeueJob").mockImplementation(async (queueName, consumerName) => {
      await sleep(5);
      return dequeue(queueName, consumerName);
    });
    await engine.addJob("pass/refill", {});
    await engine.addJob("pass/refill", {});
    return {
      runs: () => runs,
      stop: () => {
        refilling = false;
      },
    };
  }

  /** Records when each pass of the engine starts and ends. */
  function recordPasses(engine: Engine) {
    const passes: { startedAt: number; endedAt: number; report: PassReport }[] = [];
    const runPass = engine.runPass.bind(engine);
    vi.spyOn(engine, "runPass").mockImplementation(async (options) => {
      const startedAt = performance.now();
      const report = await runPass(options);
      passes.push({ startedAt, endedAt: performance.now(), report });
      return report;
    });
    return passes;
  }

  const pausesBetween = (passes: { startedAt: number; endedAt: number }[]) =>
    passes.slice(1).map((pass, index) => pass.startedAt - passes[index]!.endedAt);

  it("arms no timer while wiring the engine", async () => {
    vi.useFakeTimers();

    await wiredEngine(new InMemoryAdapter());

    expect(vi.getTimerCount()).toBe(0);
  });

  it("runPass promotes a due delayed job, claims it and reports the counts", async () => {
    registerJob("pass/run");
    const adapter = new InMemoryAdapter();
    const { engine, dispatcher } = await wiredEngine(adapter);
    const jobId = await engine.addJob("pass/run", {});
    await delayInThePast(adapter, jobId);

    const report = await engine.runPass({ claim: true });

    expect(report).toStrictEqual({
      claimed: 1,
      delayedPromoted: 1,
      staleReleased: 0,
      cronsFired: 0,
      claimCutShort: false,
      errors: [],
    });
    await dispatcher.waitForIdle();
    expect((await adapter.getJob(jobId))?.status).toBe("completed");
  });

  it("runPass with claim:false assigns nothing new", async () => {
    registerJob("pass/run");
    const adapter = new InMemoryAdapter();
    const { engine, dispatcher } = await wiredEngine(adapter);
    const jobId = await engine.addJob("pass/run", {});
    const dequeue = vi.spyOn(adapter, "dequeueJob");

    const report = await engine.runPass({ claim: false });

    expect(report.claimed).toBe(0);
    expect(report.errors).toStrictEqual([]);
    expect(dequeue).not.toHaveBeenCalled();
    expect(dispatcher.busyWorkers).toBe(0);
    expect((await adapter.getJob(jobId))?.status).toBe("pending");
  });

  it("runPass reports an adapter failure instead of throwing, and still runs the other steps", async () => {
    registerJob("pass/run");
    const adapter = new InMemoryAdapter();
    const { engine, dispatcher } = await wiredEngine(adapter);
    const jobId = await engine.addJob("pass/run", {});
    const failure = new Error("db down");
    vi.spyOn(adapter, "getReadyDelayedJobs").mockRejectedValue(failure);

    const report = await engine.runPass({ claim: true });

    expect(report.errors).toStrictEqual([failure]);
    expect(report.claimed).toBe(1);
    await dispatcher.waitForIdle();
    expect((await adapter.getJob(jobId))?.status).toBe("completed");
  });

  it.each(["releaseStaleJobs", "cleanupExpiredLocks", "dequeueJob"] as const)(
    "runPass reports a failing %s",
    async (method) => {
      const adapter = new InMemoryAdapter();
      const { engine } = await wiredEngine(adapter);
      const failure = new Error("db down");
      vi.spyOn(adapter, method).mockRejectedValue(failure);

      const report = await engine.runPass({ claim: true });

      expect(report.errors).toStrictEqual([failure]);
    },
  );

  it("sweeps stale jobs on the first pass and then waits for the deadline", async () => {
    const adapter = new InMemoryAdapter();
    const { engine } = await wiredEngine(adapter);
    const release = vi.spyOn(adapter, "releaseStaleJobs").mockResolvedValue(2);

    const first = await engine.runPass({ claim: true });
    const second = await engine.runPass({ claim: true });

    expect(first.staleReleased).toBe(2);
    expect(second.staleReleased).toBe(0);
    expect(release).toHaveBeenCalledTimes(1);
  });

  /** Marks the cron as last seen before its latest occurrence, which is thereby due. */
  async function seenAMinuteAgo(adapter: InMemoryAdapter, code: string) {
    await adapter.initCronState(code, new Date(Date.now() - 60_000));
  }

  it("has enqueued a due cron by the time the pass resolves", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2024-01-01T00:01:00.500Z"));
    JobRegistry.register({ name: "Tick tock", cron: "* * * * *", func: async () => ({}) });
    const adapter = new InMemoryAdapter();
    await seenAMinuteAgo(adapter, "tick-tock");
    const { engine } = await wiredEngine(adapter);

    const report = await engine.runPass({ claim: false });

    expect(report.cronsFired).toBe(1);
    expect(report.errors).toStrictEqual([]);
    const jobs = await adapter.listJobs(QUEUE_NAME);
    expect(jobs.map((job) => job.code)).toStrictEqual(["tick-tock"]);
  });

  it("reports a cron that fails to enqueue without holding back the others", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2024-01-01T00:01:00.500Z"));
    JobRegistry.register({ name: "First cron", cron: "* * * * *", func: async () => ({}) });
    JobRegistry.register({ name: "Second cron", cron: "* * * * *", func: async () => ({}) });
    const adapter = new InMemoryAdapter();
    await seenAMinuteAgo(adapter, "first-cron");
    await seenAMinuteAgo(adapter, "second-cron");
    const { engine } = await wiredEngine(adapter);
    const failure = new Error("db down");
    vi.spyOn(adapter, "enqueueJob").mockRejectedValueOnce(failure);

    const report = await engine.runPass({ claim: false });

    expect(report.errors).toStrictEqual([failure]);
    const jobs = await adapter.listJobs(QUEUE_NAME);
    expect(jobs.map((job) => job.code)).toStrictEqual(["second-cron"]);
  });

  it.each([
    { cronMaxLatenessMs: undefined, fired: 1 },
    { cronMaxLatenessMs: 10_000, fired: 0 },
  ])(
    "applies cronMaxLatenessMs $cronMaxLatenessMs to a cron 30s late",
    async ({ cronMaxLatenessMs, fired }) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2024-01-01T00:01:30.000Z"));
      JobRegistry.register({ name: "Tick tock", cron: "* * * * *", func: async () => ({}) });
      const adapter = new InMemoryAdapter();
      await seenAMinuteAgo(adapter, "tick-tock");
      const { engine } = await wiredEngine(adapter, { cronMaxLatenessMs });

      const report = await engine.runPass({ claim: false });

      expect(report.cronsFired).toBe(fired);
      expect(await adapter.listJobs(QUEUE_NAME)).toHaveLength(fired);
    },
  );

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1])(
    "cannot be constructed with cronMaxLatenessMs %s",
    (cronMaxLatenessMs) => {
      expect(() => buildEngine(new InMemoryAdapter(), { cronMaxLatenessMs })).toThrow(
        `cronMaxLatenessMs must be a finite number of milliseconds, zero or more: got ${cronMaxLatenessMs}`,
      );
    },
  );

  it("accepts a cronMaxLatenessMs of zero", () => {
    expect(() => buildEngine(new InMemoryAdapter(), { cronMaxLatenessMs: 0 })).not.toThrow();
  });

  it("reports a queue that fails to promote without holding back the others", async () => {
    registerJob("pass/run");
    const adapter = new InMemoryAdapter();
    // Queues are visited in ascending priority order: the failing one comes first.
    const { engine } = await wiredEngine(adapter, {
      queues: [
        { name: "broken", concurrency: 1, priority: 10 },
        { name: QUEUE_NAME, concurrency: 1, priority: 50 },
      ],
    });
    const jobId = await engine.addJob("pass/run", {});
    await delayInThePast(adapter, jobId);
    const failure = new Error("db down");
    const read = adapter.getReadyDelayedJobs.bind(adapter);
    vi.spyOn(adapter, "getReadyDelayedJobs").mockImplementation(async (queueName) => {
      if (queueName === "broken") throw failure;
      return read(queueName);
    });

    const report = await engine.runPass({ claim: false });

    expect(report.errors).toStrictEqual([failure]);
    expect((await adapter.getJob(jobId))?.status).toBe("pending");
  });

  it("hands control back while the backlog keeps refilling", async () => {
    const adapter = new InMemoryAdapter();
    const { engine, dispatcher } = await wiredEngine(adapter, { maxWorkers: 2 });
    const backlog = await startRefillingBacklog(engine, adapter);

    const pass = engine.runPass({ claim: true });
    const outcome = await Promise.race([
      pass.then(() => "returned"),
      sleep(3000).then(() => "still claiming"),
    ]);
    backlog.stop();
    await pass;
    await dispatcher.waitForIdle();

    expect(outcome).toBe("returned");
  }, 10_000);

  it("keeps the delayed step at its cadence while the backlog keeps refilling", async () => {
    const adapter = new InMemoryAdapter();
    const readAt: number[] = [];
    const read = adapter.getReadyDelayedJobs.bind(adapter);
    vi.spyOn(adapter, "getReadyDelayedJobs").mockImplementation(async (queueName) => {
      readAt.push(Date.now());
      return read(queueName);
    });
    const engine = buildEngine(adapter, { maxWorkers: 2 });
    await engine.start();
    // The backlog starts late in the step's interval: a pass that stays long in its claim step
    // then pushes the next reading well past that interval.
    await sleep(700);

    const backlog = await startRefillingBacklog(engine, adapter);
    await sleep(3000);
    const moments = [...readAt, Date.now()];
    const runsUnderBacklog = backlog.runs();
    backlog.stop();

    expect(runsUnderBacklog).toBeGreaterThan(50); // the backlog did keep the claim step busy
    const gaps = moments.slice(1).map((moment, index) => moment - moments[index]!);
    // 1s interval, plus at most one pass and one pause between passes, plus timer slack.
    expect(Math.max(...gaps)).toBeLessThan(1400);
  }, 10_000);

  it.each([
    { maxWorkers: 2, cutShort: true, when: "with a worker still free" },
    { maxWorkers: 1, cutShort: false, when: "with every worker taken" },
  ])(
    "reports claimCutShort $cutShort when the claim bound is hit $when",
    async ({ maxWorkers, cutShort }) => {
      const blocked = deferred();
      registerJob("pass/blocked", async () => {
        await blocked.promise;
        return {};
      });
      const adapter = new InMemoryAdapter();
      const { engine, dispatcher } = await wiredEngine(adapter, { maxWorkers });
      await engine.addJob("pass/blocked", {});
      await engine.addJob("pass/blocked", {});
      // A single claim outlasts the bound.
      const dequeue = adapter.dequeueJob.bind(adapter);
      vi.spyOn(adapter, "dequeueJob").mockImplementation(async (queueName, consumerName) => {
        await sleep(70);
        return dequeue(queueName, consumerName);
      });

      const report = await engine.runPass({ claim: true });
      blocked.resolve();
      await dispatcher.waitForIdle();

      expect(report.claimed).toBe(1);
      expect(report.claimCutShort).toBe(cutShort);
    },
  );

  it("runs the next pass without pausing while the claiming is cut short", async () => {
    const adapter = new InMemoryAdapter();
    const engine = buildEngine(adapter, { maxWorkers: 2 });
    const passes = recordPasses(engine);
    await engine.start();
    const backlog = await startRefillingBacklog(engine, adapter);
    await sleep(100); // past the pause that was already armed when the backlog started
    passes.length = 0;

    await sleep(600);
    const observed = [...passes];
    backlog.stop();

    expect(observed.length).toBeGreaterThanOrEqual(5);
    expect(observed.filter((pass) => pass.report.claimCutShort).length).toBeGreaterThan(
      observed.length / 2,
    );
    const pauses = pausesBetween(observed).sort((a, b) => a - b);
    // The median, so that a pass that did end with every worker taken does not count against it.
    expect(pauses[Math.floor(pauses.length / 2)]).toBeLessThan(25);
  });

  it("pauses between passes when the claiming was not cut short", async () => {
    const engine = buildEngine(new InMemoryAdapter());
    const passes = recordPasses(engine);
    await engine.start();

    await sleep(300);

    expect(passes.length).toBeGreaterThanOrEqual(3);
    expect(Math.min(...pausesBetween(passes))).toBeGreaterThan(40);
  });

  it("arms no further cycle once a shutdown is requested, even after a cut-short pass", async () => {
    const blocked = deferred();
    registerJob("pass/blocked", async () => {
      await blocked.promise;
      return {};
    });
    const engine = buildEngine(new InMemoryAdapter());
    await engine.start();
    await engine.addJob("pass/blocked", {});
    await vi.waitFor(() => expect(internals(engine).dispatcher.busyWorkers).toBe(1));
    const runPass = engine.runPass.bind(engine);
    const passes = vi.spyOn(engine, "runPass").mockImplementation(async (options) => ({
      ...(await runPass(options)),
      claimCutShort: true,
    }));
    await vi.waitFor(() => expect(passes.mock.calls.length).toBeGreaterThan(3));

    const shutdown = engine.gracefullyShutdown();
    const cycles = vi.spyOn(engine, "runCycle");
    await sleep(300);
    const cyclesWhileStopping = cycles.mock.calls.length;
    blocked.resolve();
    await shutdown;

    // At most the one cycle whose timer was armed before the request.
    expect(cyclesWhileStopping).toBeLessThanOrEqual(1);
  });

  it("waitForIdle resolves once the jobs in flight have settled, and outcomes count them", async () => {
    const blocked = deferred();
    registerJob("pass/ok", async () => {
      await blocked.promise;
      return {};
    });
    registerJob("pass/fail", async () => {
      throw new Error("boom");
    });
    registerJob("pass/sleep", async (ctx) => {
      await ctx.step.sleep("wait", 60_000);
      return {};
    });
    const adapter = new InMemoryAdapter();
    const { engine, dispatcher } = await wiredEngine(adapter);
    const none = { completed: 0, failed: 0, suspended: 0 };
    await engine.addJob("pass/ok", {});

    await engine.runPass({ claim: true });
    let idle = false;
    const whenIdle = dispatcher.waitForIdle().then(() => {
      idle = true;
    });
    await sleep(20);

    expect(idle).toBe(false);
    expect(dispatcher.busyWorkers).toBe(1);
    expect(dispatcher.bufferedJobs).toBe(0);
    const before = dispatcher.outcomes;
    expect(before).toStrictEqual(none);

    blocked.resolve();
    await whenIdle;
    expect(dispatcher.busyWorkers).toBe(0);
    expect(dispatcher.outcomes).toStrictEqual({ ...none, completed: 1 });

    await engine.addJob("pass/fail", {});
    await engine.addJob("pass/sleep", {});
    await engine.runPass({ claim: true });
    await dispatcher.waitForIdle();

    expect(dispatcher.outcomes).toStrictEqual({ completed: 1, failed: 1, suspended: 1 });
    expect(before).toStrictEqual(none); // a snapshot, not a live view
  });

  it("the standalone loop survives a failing pass", async () => {
    registerJob("pass/run");
    const adapter = new InMemoryAdapter();
    const engine = buildEngine(adapter);
    const failure = new Error("db down");
    const dequeue = vi
      .spyOn(adapter, "dequeueJob")
      .mockRejectedValueOnce(failure)
      .mockRejectedValueOnce(failure);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    await engine.start();
    const jobId = await engine.addJob("pass/run", {});

    await vi.waitFor(async () => expect((await adapter.getJob(jobId))?.status).toBe("completed"));
    expect(dequeue.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(logged).toHaveBeenCalledWith(expect.any(String), "Error during engine pass:", failure);
  });

  it("claims nothing more once a shutdown has been requested", async () => {
    const blocked = deferred();
    registerJob("pass/blocked", async () => {
      await blocked.promise;
      return {};
    });
    const adapter = new InMemoryAdapter();
    const engine = buildEngine(adapter);
    await engine.start();
    await engine.addJob("pass/blocked", {});
    await vi.waitFor(() => expect(internals(engine).dispatcher.busyWorkers).toBe(1));

    const shutdown = engine.gracefullyShutdown();
    const dequeue = vi.spyOn(adapter, "dequeueJob");
    await sleep(200); // several pass intervals, with the engine waiting for the job
    const claimsWhileStopping = dequeue.mock.calls.length;
    blocked.resolve();
    await shutdown;

    expect(claimsWhileStopping).toBe(0);
  });

  it("waits for the pass under way before disconnecting", async () => {
    const adapter = new InMemoryAdapter();
    const engine = buildEngine(adapter);
    await engine.start();
    const blocked = deferred();
    const read = vi.spyOn(adapter, "getReadyDelayedJobs").mockImplementation(async () => {
      await blocked.promise;
      return [];
    });
    await vi.waitFor(() => expect(read).toHaveBeenCalled(), { timeout: 3000 });
    const disconnect = vi.spyOn(adapter, "disconnect");

    const shutdown = engine.gracefullyShutdown();
    await sleep(300);
    const disconnectsDuringThePass = disconnect.mock.calls.length;
    blocked.resolve();
    await shutdown;

    expect(disconnectsDuringThePass).toBe(0);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
