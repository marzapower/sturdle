import { randomUUID } from "node:crypto";

import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { Engine, type FunctionDefinition, JobRegistry } from "@sturdle/engine";

import { PostgresAdapter } from "../src/adapter.js";

// End-to-end coverage of the engine driving PostgresAdapter for real: memoized steps across a
// retry, suspend/resume via step.sleep, a cron job fired once per occurrence (by one engine and by
// two), two on-demand engines ticking at once, keyed concurrency, and a dead letter with its hook.
// JobRegistry is a process-wide static, so each test resets it and stops the engines it started.
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

function randomSchema(): string {
  return `sturdle_test_e2e_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

interface WaitOptions {
  timeoutMs?: number;
  intervalMs?: number;
}

async function waitFor<T>(
  check: () => Promise<T | null | undefined>,
  options: WaitOptions = {},
): Promise<T> {
  const { timeoutMs = 15000, intervalMs = 100 } = options;
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

describe.skipIf(!TEST_DATABASE_URL)("Engine + PostgresAdapter", () => {
  const schema = randomSchema();
  let pool: Pool;
  let adapter: PostgresAdapter;
  let engine: Engine | null = null;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DATABASE_URL });
    adapter = new PostgresAdapter({ pool, schema });
    await adapter.connect();
  });

  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  });

  beforeEach(() => {
    JobRegistry.cleanUp();
  });

  afterEach(async () => {
    if (engine) {
      // Engine.stop() (bare) waits for the dispatcher's own Stoppable wrapper to have already
      // reported itself stopped, which nothing triggers on its own — gracefullyShutdown() is the
      // actual public shutdown entry point: it broadcasts a GracefullyShutdown event that every
      // Stoppable (workers, dispatcher, schedulers, the engine itself) reacts to independently,
      // then waits for the engine to reach `stopped`.
      await engine.gracefullyShutdown();
      engine = null;
    }
  }, 20000);

  it("memoizes a completed step.run across a retry", async () => {
    let runCount = 0;
    let invocationCount = 0;

    const definition: FunctionDefinition = {
      name: "memo-retry",
      event: "test/memo-retry",
      func: async (ctx) => {
        const value = await ctx.step.run("compute", async () => {
          runCount++;
          return "computed-value";
        });
        invocationCount++;
        if (invocationCount === 1) {
          throw new Error("fail on first attempt");
        }
        return { value };
      },
    };

    engine = new Engine({ databaseAdapter: adapter });
    engine.registerJobs([definition]);
    await engine.start();

    const jobId = await engine.addJob("test/memo-retry", {}, { maxAttempts: 3 });

    const job = await waitFor(async () => {
      const current = await adapter.getJob(jobId);
      return current?.status === "completed" || current?.status === "failed" ? current : null;
    });

    expect(job.status).toBe("completed");
    expect(runCount).toBe(1); // the memoized step never re-ran on the retry
    expect(invocationCount).toBe(2); // but the handler itself ran once per attempt
  }, 20000);

  it("suspends on step.sleep and resumes to completion", async () => {
    const definition: FunctionDefinition = {
      name: "sleep-resume",
      event: "test/sleep-resume",
      func: async (ctx) => {
        await ctx.step.sleep("wait", 1500);
        return { done: true };
      },
    };

    engine = new Engine({ databaseAdapter: adapter });
    engine.registerJobs([definition]);
    await engine.start();

    const jobId = await engine.addJob("test/sleep-resume", {});

    const suspended = await waitFor(async () => {
      const current = await adapter.getJob(jobId);
      return current?.status === "delayed" ? current : null;
    });
    expect(suspended.status).toBe("delayed");

    const completed = await waitFor(async () => {
      const current = await adapter.getJob(jobId);
      return current?.status === "completed" ? current : null;
    });

    expect(completed.result).toEqual({ done: true });
  }, 20000);

  it("runs a cron job once per occurrence", async () => {
    let runCount = 0;

    const definition: FunctionDefinition = {
      name: "cron-job",
      event: "test/cron-job",
      cron: "*/2 * * * * *",
      func: async () => {
        runCount++;
        return {};
      },
    };

    // Occurrences of this cron fall on the even seconds.
    const occurrenceIndex = () => Math.floor(Date.now() / 2000);

    engine = new Engine({ databaseAdapter: adapter });
    engine.registerJobs([definition]);
    const startedIn = occurrenceIndex();
    await engine.start();

    await waitFor(async () => (runCount >= 2 ? runCount : null));
    await engine.gracefullyShutdown();
    engine = null;
    const stoppedIn = occurrenceIndex();

    const jobs = await adapter.listJobsByCode("test/cron-job");
    expect(jobs.length).toBeGreaterThanOrEqual(2);
    // At most one job for each occurrence that came due while the engine was up.
    expect(jobs.length).toBeLessThanOrEqual(stoppedIn - startedIn);
  }, 20000);

  it("two engines fire one cron occurrence once", async () => {
    const code = "test/cron-two-engines";
    // A daily cron whose time of day was two minutes ago: that occurrence is due, and the next one
    // is a day away, so no other occurrence can come due while the test runs.
    const minute = 60_000;
    const occurrence = new Date(Math.floor(Date.now() / minute - 2) * minute);
    JobRegistry.register({
      name: "cron-two-engines",
      event: code,
      cron: `${occurrence.getUTCMinutes()} ${occurrence.getUTCHours()} * * *`,
      func: async () => ({}),
    });
    await adapter.initCronState(code, new Date(occurrence.getTime() - minute));

    const adapters = [new PostgresAdapter({ pool, schema }), new PostgresAdapter({ pool, schema })];
    // Neither engine goes on from its first look until both have looked: both then find the
    // occurrence due, and only claiming it can keep the second one from firing it too.
    let arrived = 0;
    let release!: () => void;
    const bothHaveLooked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const looks = adapters.map((each) => {
      const read = each.getCronState.bind(each);
      return vi.spyOn(each, "getCronState").mockImplementation(async (requested) => {
        const lastSeen = await read(requested);
        if (++arrived === adapters.length) release();
        await bothHaveLooked;
        return lastSeen;
      });
    });
    const engines = adapters.map((databaseAdapter) => new Engine({ databaseAdapter }));
    try {
      await Promise.all(engines.map((each) => each.start()));
      // Each engine has looked at the cron again, and the occurrence has been fired.
      await waitFor(async () => looks.every((spy) => spy.mock.calls.length >= 2));
      await waitFor(async () => {
        const jobs = await adapter.listJobsByCode(code);
        return jobs.some((job) => job.status === "completed") ? true : null;
      });
    } finally {
      await Promise.all(engines.map((each) => each.gracefullyShutdown()));
    }

    expect(await adapter.listJobsByCode(code)).toHaveLength(1);
    expect(await adapter.getCronState(code)).toEqual(occurrence);
  }, 20000);

  it("two on-demand engines ticking concurrently run each job once", async () => {
    const code = "test/tick-concurrent";
    const jobCount = 20;
    // Runs of each job, keyed by the number its payload carries: one per job id.
    const runs = new Map<number, number>();
    JobRegistry.register({
      name: "tick-concurrent",
      event: code,
      func: async (ctx) => {
        const { index } = ctx.event.data as { index: number };
        runs.set(index, (runs.get(index) ?? 0) + 1);
        await new Promise((resolve) => setTimeout(resolve, 20));
        return {};
      },
    });
    const engines = ["tick-a", "tick-b"].map(
      (instanceId) =>
        new Engine({
          databaseAdapter: new PostgresAdapter({ pool, schema }),
          mode: "on-demand",
          instanceId,
        }),
    );

    try {
      // Both started before either ticks, so that the two ticks do overlap.
      await Promise.all(engines.map((each) => each.start()));
      const jobIds: string[] = [];
      for (let index = 0; index < jobCount; index++) {
        jobIds.push(await engines[0]!.addJob(code, { index }));
      }

      const results = await Promise.all(engines.map((each) => each.tick()));

      expect(jobIds.map((_, index) => runs.get(index))).toEqual(jobIds.map(() => 1));
      expect(results[0]!.jobs.completed + results[1]!.jobs.completed).toBe(jobCount);
      expect(results.every((result) => result.jobs.completed > 0)).toBe(true);
      const jobs = await adapter.listJobsByCode(code);
      expect(jobs.map((job) => job.id).sort()).toEqual([...jobIds].sort());
      expect(jobs.every((job) => job.status === "completed" && job.attempts === 1)).toBe(true);
    } finally {
      await Promise.all(engines.map((each) => each.gracefullyShutdown()));
    }
  }, 20000);

  it("hands back a job claimed as a shutdown comes, claimable again and with its attempt", async () => {
    let runs = 0;
    JobRegistry.register({
      name: "claimed-at-shutdown",
      event: "test/claimed-at-shutdown",
      func: async () => {
        runs++;
        return {};
      },
    });
    let claimed!: () => void;
    const claimTaken = new Promise<void>((resolve) => (claimed = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const dequeue = adapter.dequeueJob.bind(adapter);
    let held = false;
    // Holds the claim once the database has committed it and before the engine receives it.
    const spy = vi.spyOn(adapter, "dequeueJob").mockImplementation(async (queueName, consumer) => {
      const job = await dequeue(queueName, consumer);
      if (job && !held) {
        held = true;
        claimed();
        await released;
      }
      return job;
    });
    const first = new Engine({ databaseAdapter: adapter });
    engine = first;
    await first.start();
    const jobId = await first.addJob("test/claimed-at-shutdown", {});
    await claimTaken;

    const shutdown = first.gracefullyShutdown();
    release();
    await shutdown;
    engine = null;
    spy.mockRestore();

    expect(runs).toBe(0);
    expect(await adapter.getJob(jobId)).toMatchObject({ status: "delayed", attempts: 0 });
    const delayed = await pool.query(`SELECT 1 FROM "${schema}".delayed_jobs WHERE job_id = $1`, [
      jobId,
    ]);
    expect(delayed.rowCount).toBe(1);

    engine = new Engine({ databaseAdapter: adapter });
    await engine.start();
    const completed = await waitFor(async () => {
      const job = await adapter.getJob(jobId);
      return job?.status === "completed" ? job : null;
    });
    expect(runs).toBe(1);
    expect(completed.attempts).toBe(1);
  }, 30000);

  it("enforces a keyed concurrency limit of 1", async () => {
    let running = 0;
    let maxObservedConcurrency = 0;

    const definition: FunctionDefinition = {
      name: "keyed-concurrency",
      event: "test/keyed-concurrency",
      concurrency: { limit: 1, key: "resourceId" },
      func: async () => {
        running++;
        maxObservedConcurrency = Math.max(maxObservedConcurrency, running);
        await new Promise((resolve) => setTimeout(resolve, 400));
        running--;
        return {};
      },
    };

    engine = new Engine({ databaseAdapter: adapter, maxWorkers: 5 });
    engine.registerJobs([definition]);
    await engine.start();

    const jobId1 = await engine.addJob("test/keyed-concurrency", { resourceId: "shared" });
    const jobId2 = await engine.addJob("test/keyed-concurrency", { resourceId: "shared" });

    await waitFor(async () => {
      const [j1, j2] = await Promise.all([adapter.getJob(jobId1), adapter.getJob(jobId2)]);
      return j1?.status === "completed" && j2?.status === "completed" ? true : null;
    });

    expect(maxObservedConcurrency).toBe(1);
  }, 20000);

  it("dead-letters a job that exhausts its (single) attempt and calls onDeadLetter", async () => {
    const deadLetters: { jobId: string; error: string; attempts: number }[] = [];

    const definition: FunctionDefinition = {
      name: "always-fails",
      event: "test/always-fails",
      func: async () => {
        throw new Error("boom");
      },
      onDeadLetter: async (ctx) => {
        deadLetters.push({ jobId: ctx.jobId, error: ctx.error, attempts: ctx.attempts });
      },
    };

    engine = new Engine({ databaseAdapter: adapter });
    engine.registerJobs([definition]);
    await engine.start();

    const jobId = await engine.addJob("test/always-fails", {}, { maxAttempts: 1 });

    const failed = await waitFor(async () => {
      const current = await adapter.getJob(jobId);
      return current?.status === "failed" ? current : null;
    });

    expect(failed.status).toBe("failed");
    expect(failed.metadata?.deadLetter).toBeDefined();
    expect(deadLetters).toHaveLength(1);
    expect(deadLetters[0]?.jobId).toBe(jobId);
  }, 20000);
});
