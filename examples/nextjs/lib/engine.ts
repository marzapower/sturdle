import { Engine } from "@sturdle/engine";
import { PostgresAdapter } from "@sturdle/postgres";

import "../jobs/email-send";

// One engine per Node process. Next.js re-evaluates modules in development (hot reload) and
// may load this file from more than one bundle (instrumentation, route handlers), so the
// instance is parked on `globalThis`: whoever gets there first creates and starts it, everyone
// else awaits the same promise. Without this guard the dev server would start a second set of
// workers polling the same tables.
//
// The `STURDLE_MODE` environment variable picks how the engine works: "standalone" (the default)
// polls for jobs in this process, "on-demand" works only while `engine.tick()` runs.
declare global {
  var __sturdleEngine: Promise<Engine> | undefined;
}

export function getEngine(): Promise<Engine> {
  if (!globalThis.__sturdleEngine) {
    globalThis.__sturdleEngine = startEngine().catch((error: unknown) => {
      // A start that failed (database unreachable, say) is not kept: a later call tries again.
      globalThis.__sturdleEngine = undefined;
      throw error;
    });
  }
  return globalThis.__sturdleEngine;
}

async function startEngine(): Promise<Engine> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is not set (see .env.example)");
  }

  const databaseAdapter = new PostgresAdapter({ connectionString });
  const engine = new Engine({
    databaseAdapter,
    onEvent: (event) => {
      if (event.type === "job.dead-lettered") {
        console.error("[sturdle] dead-lettered", event.jobId, event.error);
      }
      // Work has been due for too long: in "on-demand", check that something calls the tick route.
      if (event.type === "engine.lag") {
        const seconds = Math.round(event.ageMs / 1000);
        console.warn(`[sturdle] lag on queue "${event.queue}": work overdue for ${seconds} s`);
      }
    },
  });

  // Connects and applies the migrations if needed; in "standalone" it also starts polling for
  // jobs, in "on-demand" it arms no timer.
  try {
    await engine.start();
  } catch (error) {
    // The next attempt builds its own adapter: close the pool of this one.
    await databaseAdapter.disconnect().catch(() => {});
    throw error;
  }
  console.log(`[sturdle] engine started (${engine.mode})`);
  return engine;
}
