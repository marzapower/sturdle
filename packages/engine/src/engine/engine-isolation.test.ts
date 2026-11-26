import { afterEach, describe, expect, it, vi } from "vitest";

import { InMemoryAdapter } from "../database/in-memory-adapter.js";
import { Engine } from "./engine.js";
import { JobRegistry } from "./registry.js";

describe("Engine isolation", () => {
  const engines: Engine[] = [];

  // Shut down whatever a failing assertion left running; a no-op for engines already stopped.
  afterEach(async () => {
    await Promise.all(engines.splice(0).map((engine) => engine.gracefullyShutdown()));
    JobRegistry.cleanUp();
  });

  it("two engines in one process do not share workers or counters", async () => {
    const ranOn: string[] = [];
    JobRegistry.register({
      name: "iso",
      event: "iso/run",
      func: async () => {
        ranOn.push("x");
        return {};
      },
    });
    const a = new Engine({ databaseAdapter: new InMemoryAdapter(), instanceId: "a" });
    const b = new Engine({ databaseAdapter: new InMemoryAdapter(), instanceId: "b" });
    engines.push(a, b);
    await a.start();
    await b.start();

    await a.addJob("iso/run", {});
    await vi.waitFor(async () => expect((await a.getStats()).jobs.completed).toBe(1));

    const statsOfB = await b.getStats();
    expect(statsOfB.jobs.completed).toBe(0);
    // No worker of "a" was handed over to "b".
    expect(statsOfB.workers).toStrictEqual({ total: 10, available: 10, running: 0 });
    expect(ranOn).toHaveLength(1);

    await a.gracefullyShutdown();
    expect((await b.getStats()).system.isHealthy).toBe(true); // b was not stopped with a

    // "b" still runs jobs on its own.
    await b.addJob("iso/run", {});
    await vi.waitFor(async () => expect((await b.getStats()).jobs.completed).toBe(1));
    expect(ranOn).toHaveLength(2);

    await b.gracefullyShutdown();
  });
});
