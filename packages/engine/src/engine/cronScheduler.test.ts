import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { InMemoryAdapter } from "../database/in-memory-adapter.js";
import { CronScheduler, type CronSchedulerOptions } from "./cronScheduler.js";
import { DatabaseEngine } from "./database-engine.js";
import { JobRegistry } from "./registry.js";

const CODE = "every-minute-job";
const HOUR_MS = 60 * 60_000;

const at = (time: string) => new Date(`2024-01-01T${time}Z`);

describe("CronScheduler", () => {
  let adapter: InMemoryAdapter;
  let databaseEngine: DatabaseEngine;
  let enqueue: ReturnType<typeof vi.fn<CronSchedulerOptions["enqueue"]>>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(at("00:00:30.000"));
    adapter = new InMemoryAdapter();
    databaseEngine = new DatabaseEngine({ adapter });
    enqueue = vi.fn<CronSchedulerOptions["enqueue"]>().mockResolvedValue(undefined);
  });

  afterEach(() => {
    JobRegistry.cleanUp();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function register(cron: string, name = "Every minute job") {
    JobRegistry.register({ name, cron, func: async () => Promise.resolve({}) });
  }

  function buildScheduler(options: Partial<CronSchedulerOptions> = {}) {
    return new CronScheduler(databaseEngine, { enqueue, ...options });
  }

  it("fires nothing the first time it sees a cron, and records now", async () => {
    register("* * * * *");

    const fired = await buildScheduler().runDue();

    expect(fired).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
    expect(await adapter.getCronState(CODE)).toEqual(at("00:00:30.000"));
  });

  it("fires once when an occurrence has passed since the last one seen", async () => {
    register("* * * * *");
    const scheduler = buildScheduler();
    await scheduler.runDue();

    vi.setSystemTime(at("00:01:00.250"));
    const fired = await scheduler.runDue();

    expect(fired).toBe(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(CODE);
    expect(await adapter.getCronState(CODE)).toEqual(at("00:01:00.000"));
  });

  it("does not fire the same occurrence twice across two passes", async () => {
    register("* * * * *");
    const scheduler = buildScheduler();
    await scheduler.runDue();

    vi.setSystemTime(at("00:01:00.000")); // exactly the occurrence
    expect(await scheduler.runDue()).toBe(1);
    expect(await scheduler.runDue()).toBe(0);
    vi.setSystemTime(at("00:01:00.999"));
    expect(await scheduler.runDue()).toBe(0);
    vi.setSystemTime(at("00:01:59.999"));
    expect(await scheduler.runDue()).toBe(0);

    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("collapses several missed occurrences into one firing", async () => {
    register("* * * * *");
    const scheduler = buildScheduler();
    await scheduler.runDue();

    vi.setSystemTime(at("00:05:30.000"));
    const fired = await scheduler.runDue();

    expect(fired).toBe(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(await adapter.getCronState(CODE)).toEqual(at("00:05:00.000"));
  });

  it("does not fire an occurrence older than cronMaxLatenessMs, and does not fire it later either", async () => {
    register("0 9 * * *");
    vi.setSystemTime(at("08:00:00.000"));
    const scheduler = buildScheduler();
    await scheduler.runDue();

    vi.setSystemTime(at("10:00:00.001")); // the 09:00 occurrence is over an hour old
    expect(await scheduler.runDue()).toBe(0);
    expect(await adapter.getCronState(CODE)).toEqual(at("09:00:00.000"));

    // Recorded as seen: not even a scheduler that tolerates more lateness fires it.
    expect(await buildScheduler({ cronMaxLatenessMs: 24 * HOUR_MS }).runDue()).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("fires an occurrence exactly one hour old by default", async () => {
    register("0 9 * * *");
    vi.setSystemTime(at("08:00:00.000"));
    const scheduler = buildScheduler();
    await scheduler.runDue();

    vi.setSystemTime(at("10:00:00.000"));

    expect(await scheduler.runDue()).toBe(1);
  });

  it.each([
    { cronMaxLatenessMs: 10_000, time: "09:00:10.001", fired: 0 },
    { cronMaxLatenessMs: 3 * HOUR_MS, time: "11:30:00.000", fired: 1 },
  ])(
    "honours a cronMaxLatenessMs of $cronMaxLatenessMs at $time",
    async ({ cronMaxLatenessMs, time, fired }) => {
      register("0 9 * * *");
      vi.setSystemTime(at("08:00:00.000"));
      const scheduler = buildScheduler({ cronMaxLatenessMs });
      await scheduler.runDue();

      vi.setSystemTime(at(time));

      expect(await scheduler.runDue()).toBe(fired);
      expect(enqueue).toHaveBeenCalledTimes(fired);
    },
  );

  it("does not fire when another instance advanced the state first", async () => {
    register("* * * * *");
    const scheduler = buildScheduler();
    await scheduler.runDue();
    const advance = vi.spyOn(adapter, "advanceCronState").mockResolvedValue(false);

    vi.setSystemTime(at("00:01:00.250"));
    const fired = await scheduler.runDue();

    expect(advance).toHaveBeenCalledWith(CODE, at("00:01:00.000"));
    expect(fired).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("evaluates the time it is given rather than the clock", async () => {
    register("* * * * *");
    const scheduler = buildScheduler();

    await scheduler.runDue(at("06:00:30.000"));

    expect(await scheduler.runDue(at("06:01:00.000"))).toBe(1);
    expect(await adapter.getCronState(CODE)).toEqual(at("06:01:00.000"));
  });

  it("throws when the database fails, after evaluating the other crons", async () => {
    register("* * * * *", "First cron");
    register("* * * * *", "Second cron");
    const scheduler = buildScheduler();
    await scheduler.runDue();
    const failure = new Error("db down");
    vi.spyOn(adapter, "getCronState").mockRejectedValueOnce(failure);

    vi.setSystemTime(at("00:01:00.250"));

    await expect(scheduler.runDue()).rejects.toBe(failure);
    expect(enqueue.mock.calls).toStrictEqual([["second-cron"]]);
  });
});
