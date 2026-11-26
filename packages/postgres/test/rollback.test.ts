import type { Pool } from "pg";
import { describe, expect, it } from "vitest";

import { PostgresAdapter } from "../src/adapter.js";
import { migrate } from "../src/migrate.js";

// A client whose ROLLBACK failed may still be inside its transaction: it must be released with the
// error, which makes the pool discard it. No database is needed: the pool is a stand-in.

const failure = new Error("statement failed");
const rollbackFailure = new Error("rollback failed");

/** A pool of one client that fails every statement after BEGIN, and its ROLLBACK if asked to. */
function failingPool({ rollbackFails }: { rollbackFails: boolean }) {
  const released: unknown[] = [];
  const client = {
    query: async (text: string) => {
      if (text.startsWith("BEGIN")) return { rows: [], rowCount: 0 };
      if (text === "ROLLBACK") {
        if (rollbackFails) throw rollbackFailure;
        return { rows: [], rowCount: 0 };
      }
      throw failure;
    },
    release: (error?: unknown) => {
      released.push(error);
    },
  };
  const pool = {
    // What `migrate` reads before it takes a client: nothing has been applied.
    query: async () => Promise.reject(Object.assign(new Error("no table"), { code: "42P01" })),
    connect: async () => client,
  } as unknown as Pool;
  return { pool, released };
}

const transactions = [
  ["migrate()", (pool: Pool) => migrate(pool, "sturdle")],
  [
    "an adapter transaction",
    (pool: Pool) => new PostgresAdapter({ pool }).dequeueJob("default", "consumer"),
  ],
] as const;

describe.each(transactions)("a failed transaction of %s", (_, run) => {
  it("discards the client when ROLLBACK fails too", async () => {
    const { pool, released } = failingPool({ rollbackFails: true });

    await expect(run(pool)).rejects.toBe(failure);

    expect(released).toStrictEqual([rollbackFailure]);
  });

  it("returns the client to the pool when ROLLBACK succeeds", async () => {
    const { pool, released } = failingPool({ rollbackFails: false });

    await expect(run(pool)).rejects.toBe(failure);

    expect(released).toStrictEqual([undefined]);
  });
});
