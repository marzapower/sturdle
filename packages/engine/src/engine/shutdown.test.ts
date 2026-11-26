import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Dispatcher } from "./dispatcher.js";
import type { Job } from "../database/types.js";
import {
  Engine,
  type EngineMode,
  type EngineOptions,
  InMemoryAdapter,
  JobRegistry,
} from "../index.js";

const QUEUE_NAME = "default";
const SHUT_DOWN = "The engine has been shut down";

const MODES = ["standalone", "on-demand"] as const;
const METHODS = ["gracefullyShutdown", "shutdown"] as const;
const MODES_AND_METHODS = MODES.flatMap((mode) => METHODS.map((method) => [mode, method] as const));

interface DispatcherInternals {
  jobQueue: Job[];
  workers: Set<{ isAvailable: boolean }>;
}

const dispatcherOf = (engine: Engine) =>
  (engine as unknown as { dispatcher: Dispatcher }).dispatcher;

const dispatcherInternals = (engine: Engine) =>
  dispatcherOf(engine) as unknown as DispatcherInternals;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function registerJob(
  event: string,
  func: () => Promise<unknown> = async () => Promise.resolve({}),
  queue?: string,
) {
  JobRegistry.register({ name: event, event, func, queue });
}

const engines: Engine[] = [];

function buildEngine(adapter: InMemoryAdapter, options: Partial<EngineOptions> = {}): Engine {
  const engine = new Engine({ databaseAdapter: adapter, ...options });
  engines.push(engine);
  return engine;
}

const inMode = (mode: EngineMode, adapter: InMemoryAdapter) => buildEngine(adapter, { mode });

/** Asks the engine to shut down. After `shutdown()` alone it is not shut down a second time. */
function request(engine: Engine, method: (typeof METHODS)[number]): Promise<void> {
  if (method === "shutdown") engines.splice(engines.indexOf(engine), 1);
  return engine[method]();
}

/** Holds the first claim that takes a job: the database has given it, the engine has not got it. */
function holdClaim(adapter: InMemoryAdapter) {
  const claimed = deferred();
  const released = deferred();
  const dequeue = adapter.dequeueJob.bind(adapter);
  let held = false;
  vi.spyOn(adapter, "dequeueJob").mockImplementation(async (queueName, consumerName) => {
    const job = await dequeue(queueName, consumerName);
    if (job && !held) {
      held = true;
      claimed.resolve();
      await released.promise;
    }
    return job;
  });
  return { claimed: claimed.promise, release: released.resolve };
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

describe("A job claimed as a shutdown comes", () => {
  it.each(MODES_AND_METHODS)(
    "is handed back, claimable again and with its attempt (%s, %s())",
    async (mode, method) => {
      const run = vi.fn(async () => Promise.resolve({}));
      registerJob("shutdown/run", run);
      const adapter = new InMemoryAdapter();
      const claim = holdClaim(adapter);
      const engine = inMode(mode, adapter);
      await engine.start();
      const jobId = await engine.addJob("shutdown/run", {});
      const tick = mode === "on-demand" ? engine.tick() : undefined;
      await claim.claimed;

      const shutdown = request(engine, method);
      claim.release();
      await Promise.all([shutdown, tick]);

      expect(run).not.toHaveBeenCalled();
      const handedBack = await adapter.getJob(jobId);
      expect(handedBack).toMatchObject({ status: "delayed", attempts: 0 });
      expect(handedBack?.delayUntil?.getTime()).toBeLessThanOrEqual(Date.now());

      // Another engine runs it, as its first attempt.
      const next = buildEngine(adapter);
      await next.start();
      await vi.waitFor(
        async () => expect((await adapter.getJob(jobId))?.status).toBe("completed"),
        { timeout: 3000 },
      );
      expect(run).toHaveBeenCalledTimes(1);
      expect((await adapter.getJob(jobId))?.attempts).toBe(1);
    },
  );

  it.each(MODES_AND_METHODS)(
    "is the last claim: no further queue is asked (%s, %s())",
    async (mode, method) => {
      registerJob("shutdown/second", undefined, "second");
      const adapter = new InMemoryAdapter();
      const asked = deferred();
      const released = deferred();
      const dequeue = adapter.dequeueJob.bind(adapter);
      let hold = false;
      const claims = vi
        .spyOn(adapter, "dequeueJob")
        .mockImplementation(async (queueName, consumerName) => {
          if (hold && queueName === "first") {
            hold = false;
            asked.resolve();
            await released.promise;
          }
          return dequeue(queueName, consumerName);
        });
      const engine = buildEngine(adapter, {
        mode,
        queues: [
          { name: "first", concurrency: 1, priority: 1 },
          { name: "second", concurrency: 1, priority: 2 },
        ],
      });
      await engine.start();
      hold = true;
      const jobId = await engine.addJob("shutdown/second", {});
      claims.mockClear();
      const tick = mode === "on-demand" ? engine.tick() : undefined;
      await asked.promise;

      const shutdown = request(engine, method);
      released.resolve();
      await Promise.all([shutdown, tick]);

      expect(claims.mock.calls.map(([queueName]) => queueName)).toStrictEqual(["first"]);
      expect(await adapter.getJob(jobId)).toMatchObject({ status: "pending", attempts: 0 });
    },
  );

  it("is handed back when it was waiting in the buffer", async () => {
    registerJob("shutdown/run");
    const adapter = new InMemoryAdapter();
    const engine = inMode("on-demand", adapter);
    const jobId = await engine.addJob("shutdown/run", {});
    const claimed = await adapter.dequeueJob(QUEUE_NAME, "consumer");
    dispatcherInternals(engine).jobQueue.push(claimed!);

    await engine.gracefullyShutdown();

    expect(await adapter.getJob(jobId)).toMatchObject({ status: "delayed", attempts: 0 });
  });

  it("stays in the buffer while no worker can take it", async () => {
    registerJob("shutdown/run");
    const adapter = new InMemoryAdapter();
    const engine = inMode("on-demand", adapter);
    await engine.addJob("shutdown/run", {});
    const claimed = await adapter.dequeueJob(QUEUE_NAME, "consumer");
    dispatcherInternals(engine).jobQueue.push(claimed!);
    for (const worker of dispatcherInternals(engine).workers) {
      vi.spyOn(worker, "isAvailable", "get").mockReturnValue(false);
    }

    await dispatcherOf(engine).assignAndClaim(false);

    expect(dispatcherOf(engine).bufferedJobs).toBe(1);
  });

  it("is left to the stale sweep, and logged, if it cannot be handed back", async () => {
    registerJob("shutdown/run");
    const adapter = new InMemoryAdapter();
    const claim = holdClaim(adapter);
    const failure = new Error("db down");
    vi.spyOn(adapter, "suspendJob").mockRejectedValue(failure);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const engine = inMode("standalone", adapter);
    await engine.start();
    const jobId = await engine.addJob("shutdown/run", {});
    await claim.claimed;

    const shutdown = engine.gracefullyShutdown();
    claim.release();
    await shutdown;

    expect(await adapter.getJob(jobId)).toMatchObject({ status: "processing", attempts: 1 });
    expect(logged).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining(jobId),
      failure,
    );
  });
});

describe("Bounded shutdown", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  /** Follows a shutdown on the fake clock. */
  function follow(shutdown: Promise<void>) {
    const state = { done: false, promise: shutdown };
    state.promise = shutdown.then(() => {
      state.done = true;
    });
    return state;
  }

  const warnings = () => vi.spyOn(console, "warn").mockImplementation(() => {});
  const gaveUpOn = (what: string) => expect.stringContaining(`${what} after 10000 ms`) as string;

  /** Makes the delayed step of the next pass that runs it last until `release` is called. */
  function holdPass(adapter: InMemoryAdapter) {
    const blocked = deferred();
    const read = vi.spyOn(adapter, "getReadyDelayedJobs").mockImplementation(async () => {
      await blocked.promise;
      return [];
    });
    return { read, release: blocked.resolve };
  }

  it.each(METHODS)("gives up after 10 s on a pass that does not end (%s())", async (method) => {
    const adapter = new InMemoryAdapter();
    const engine = inMode("standalone", adapter);
    await engine.start();
    const pass = holdPass(adapter);
    await vi.advanceTimersByTimeAsync(1100);
    expect(pass.read).toHaveBeenCalledTimes(1);
    const warned = warnings();
    const disconnect = vi.spyOn(adapter, "disconnect");

    const shutdown = follow(request(engine, method));
    await vi.advanceTimersByTimeAsync(9_900);
    const doneBeforeTheBound = shutdown.done;
    await vi.advanceTimersByTimeAsync(1_000);

    expect(doneBeforeTheBound).toBe(false);
    expect(shutdown.done).toBe(true);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(warned).toHaveBeenCalledWith(expect.any(String), gaveUpOn("still under way"));

    // The pass ending late arms no further cycle.
    pass.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up after 10 s on the pass of a tick that does not end", async () => {
    const adapter = new InMemoryAdapter();
    const engine = inMode("on-demand", adapter);
    await engine.start();
    const pass = holdPass(adapter);
    const tick = engine.tick();
    await vi.advanceTimersByTimeAsync(0);
    const warned = warnings();

    const shutdown = follow(request(engine, "shutdown"));
    await vi.advanceTimersByTimeAsync(9_999);
    const doneBeforeTheBound = shutdown.done;
    await vi.advanceTimersByTimeAsync(1);

    expect(doneBeforeTheBound).toBe(false);
    expect(shutdown.done).toBe(true);
    expect(adapter.isConnected()).toBe(false);
    expect(warned).toHaveBeenCalledWith(expect.any(String), gaveUpOn("still under way"));

    pass.release();
    await vi.advanceTimersByTimeAsync(1000);
    await tick;
  });

  it.each(MODES)("gives up after 10 s on a start that does not end (%s)", async (mode) => {
    const adapter = new InMemoryAdapter();
    const blocked = deferred();
    const connect = adapter.connect.bind(adapter);
    vi.spyOn(adapter, "connect").mockImplementation(async () => {
      await blocked.promise;
      await connect();
    });
    const engine = inMode(mode, adapter);
    const starting = engine.start().catch((error: unknown) => error);
    const warned = warnings();

    const shutdown = follow(request(engine, "shutdown"));
    await vi.advanceTimersByTimeAsync(9_999);
    const doneBeforeTheBound = shutdown.done;
    await vi.advanceTimersByTimeAsync(1);

    expect(doneBeforeTheBound).toBe(false);
    expect(shutdown.done).toBe(true);
    expect(warned).toHaveBeenCalledWith(expect.any(String), gaveUpOn("still under way"));

    // The connection that comes too late is closed again, and the start fails.
    blocked.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(await starting).toStrictEqual(new Error(SHUT_DOWN));
    expect(adapter.isConnected()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fails a start whose first pass the shutdown stopped waiting for", async () => {
    const adapter = new InMemoryAdapter();
    const pass = holdPass(adapter);
    const engine = inMode("standalone", adapter);
    const starting = engine.start().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(pass.read).toHaveBeenCalledTimes(1);
    warnings();

    const shutdown = follow(request(engine, "shutdown"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(shutdown.done).toBe(true);
    pass.release();
    await vi.advanceTimersByTimeAsync(0);

    expect(await starting).toStrictEqual(new Error(SHUT_DOWN));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up after 10 s on a database that does not disconnect", async () => {
    const adapter = new InMemoryAdapter();
    const engine = inMode("on-demand", adapter);
    await engine.start();
    vi.spyOn(adapter, "disconnect").mockReturnValue(new Promise<void>(() => {}));
    const warned = warnings();

    const shutdown = follow(request(engine, "shutdown"));
    await vi.advanceTimersByTimeAsync(9_999);
    const doneBeforeTheBound = shutdown.done;
    await vi.advanceTimersByTimeAsync(1);

    expect(doneBeforeTheBound).toBe(false);
    expect(shutdown.done).toBe(true);
    expect(warned).toHaveBeenCalledWith(expect.any(String), gaveUpOn("still not disconnected"));
  });

  it("rejects if the database fails to disconnect", async () => {
    const adapter = new InMemoryAdapter();
    const engine = inMode("on-demand", adapter);
    await engine.start();
    const failure = new Error("cannot disconnect");
    vi.spyOn(adapter, "disconnect").mockRejectedValueOnce(failure);

    await expect(request(engine, "shutdown")).rejects.toBe(failure);
  });

  it("arms no further cycle after shutdown(), without gracefullyShutdown()", async () => {
    const engine = inMode("standalone", new InMemoryAdapter());
    await engine.start();

    const shutdown = request(engine, "shutdown");
    await vi.advanceTimersByTimeAsync(1000);
    await shutdown;
    const cycles = vi.spyOn(engine, "runCycle");
    const timersLeft = vi.getTimerCount();
    await vi.advanceTimersByTimeAsync(1000);

    expect(timersLeft).toBe(0);
    expect(cycles).not.toHaveBeenCalled();
  });
});

describe("start() after a shutdown", () => {
  it.each(MODES_AND_METHODS)(
    "rejects and does not connect again (%s, %s())",
    async (mode, method) => {
      const adapter = new InMemoryAdapter();
      const engine = inMode(mode, adapter);
      await engine.start();
      await request(engine, method);
      const connect = vi.spyOn(adapter, "connect");

      await expect(engine.start()).rejects.toThrow(SHUT_DOWN);

      expect(connect).not.toHaveBeenCalled();
      expect(adapter.isConnected()).toBe(false);
    },
  );

  it.each(MODES)("rejects on an engine that had never started (%s)", async (mode) => {
    const adapter = new InMemoryAdapter();
    const engine = inMode(mode, adapter);
    await engine.gracefullyShutdown();
    const connect = vi.spyOn(adapter, "connect");

    await expect(engine.start()).rejects.toThrow(SHUT_DOWN);

    expect(connect).not.toHaveBeenCalled();
  });

  it("rejects from the moment the shutdown is requested", async () => {
    const engine = inMode("standalone", new InMemoryAdapter());
    await engine.start();

    const shutdown = engine.gracefullyShutdown();

    await expect(engine.start()).rejects.toThrow(SHUT_DOWN);
    await shutdown;
  });
});
