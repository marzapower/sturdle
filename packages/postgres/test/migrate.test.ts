import { randomUUID } from "node:crypto";

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { migrate, migrationsSql } from "../src/migrate.js";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

function randomSchema(): string {
  return `sturdle_test_migrate_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

describe("migrationsSql", () => {
  it("substitutes the schema placeholder and rejects an invalid schema name", () => {
    const files = migrationsSql("my_schema");
    expect(files.length).toBeGreaterThan(0);
    expect(files[0]?.id).toBe("0001_init");
    expect(files[0]?.sql).toContain('"my_schema".jobs');
    expect(files[0]?.sql).not.toContain("{{schema}}");

    expect(() => migrationsSql("not-valid")).toThrow();
  });

  it("defaults to the sturdle schema", () => {
    const files = migrationsSql();
    expect(files[0]?.sql).toContain('"sturdle".jobs');
  });
});

describe.skipIf(!TEST_DATABASE_URL)("migrate", () => {
  const schemas: string[] = [];
  const recordingPools: Pool[] = [];
  const knownIds = migrationsSql().map(({ id }) => id);
  let pool: Pool;

  function newSchema(): string {
    const schema = randomSchema();
    schemas.push(schema);
    return schema;
  }

  async function appliedIds(schema: string): Promise<string[]> {
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM "${schema}".schema_migrations ORDER BY id`,
    );
    return rows.map((r) => r.id);
  }

  async function relationExists(schema: string, relation: string): Promise<boolean> {
    const { rows } = await pool.query<{ found: boolean }>(
      "SELECT to_regclass($1) IS NOT NULL AS found",
      [`${schema}.${relation}`],
    );
    return rows[0]!.found;
  }

  /**
   * A dedicated pool that records every statement its clients send, `pool.query` included.
   * `rewrite` may replace a statement before it reaches Postgres, to provoke a server error.
   */
  function recordingPool(rewrite: (text: string) => string = (text) => text) {
    const statements: string[] = [];
    const recorded = new Pool({ connectionString: TEST_DATABASE_URL });
    recordingPools.push(recorded);
    recorded.on("connect", (client) => {
      const query = client.query.bind(client) as (...args: unknown[]) => never;
      vi.spyOn(client, "query").mockImplementation((...args: unknown[]) => {
        const [text, ...rest] = args;
        if (typeof text !== "string") throw new Error("expected the statement as a string");
        statements.push(text);
        return query(rewrite(text), ...rest);
      });
    });
    return { recorded, statements };
  }

  beforeAll(() => {
    pool = new Pool({ connectionString: TEST_DATABASE_URL });
  });

  afterAll(async () => {
    for (const schema of schemas) {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
    for (const recorded of recordingPools) {
      await recorded.end();
    }
    await pool.end();
  });

  it("is idempotent and applies each migration exactly once under concurrent calls", async () => {
    const schema = newSchema();

    const [resultA, resultB] = await Promise.all([migrate(pool, schema), migrate(pool, schema)]);

    const totalApplied = resultA.applied.length + resultB.applied.length;
    expect(totalApplied).toBe(2);
    expect([...resultA.applied, ...resultB.applied]).toEqual(["0001_init", "0002_cron_state"]);

    expect(await appliedIds(schema)).toEqual(["0001_init", "0002_cron_state"]);

    // Running it again afterwards applies nothing more.
    const third = await migrate(pool, schema);
    expect(third.applied).toEqual([]);
  });

  it("applies 0002 on top of a schema that only has 0001", async () => {
    const schema = newSchema();
    const [initial] = migrationsSql(schema);
    await pool.query(`CREATE SCHEMA "${schema}"`);
    await pool.query(
      `CREATE TABLE "${schema}".schema_migrations (
         id TEXT NOT NULL PRIMARY KEY,
         applied_at TIMESTAMPTZ(3) NOT NULL DEFAULT now()
       )`,
    );
    await pool.query(initial!.sql);
    await pool.query(`INSERT INTO "${schema}".schema_migrations (id) VALUES ($1)`, [initial!.id]);

    const result = await migrate(pool, schema);

    expect(result.applied).toEqual(["0002_cron_state"]);
    expect(await appliedIds(schema)).toEqual(["0001_init", "0002_cron_state"]);
    await expect(
      pool.query(`SELECT code, last_occurrence, updated_at FROM "${schema}".cron_state`),
    ).resolves.toMatchObject({ rows: [] });
  });

  it("takes no session-level advisory lock", async () => {
    const schema = newSchema();
    const { recorded, statements } = recordingPool();

    const result = await migrate(recorded, schema);

    expect(result.applied).toEqual(knownIds);
    // The whole run was observed, from the lock it does take to the last migration.
    expect(statements).toContainEqual(expect.stringContaining("pg_advisory_xact_lock("));
    for (const { sql } of migrationsSql(schema)) expect(statements).toContain(sql);
    expect(statements.filter((s) => /pg_advisory_lock\(|pg_advisory_unlock\(/.test(s))).toEqual([]);
  });

  it("issues a single read when everything is applied", async () => {
    const schema = newSchema();
    const { recorded, statements } = recordingPool();
    await migrate(recorded, schema);
    statements.length = 0;
    const poolQuery = vi.spyOn(recorded, "query");

    const result = await migrate(recorded, schema);

    expect(result).toEqual({ applied: [] });
    expect(statements).toEqual([`SELECT id FROM "${schema}".schema_migrations`]);
    // Through the pool itself: no client is checked out and held for a no-op.
    expect(poolQuery).toHaveBeenCalledOnce();
  });

  it("ten concurrent migrate() calls on a fresh schema apply each migration once", async () => {
    const schema = newSchema();

    const results = await Promise.all(Array.from({ length: 10 }, () => migrate(pool, schema)));

    expect(results.flatMap((result) => result.applied).sort()).toEqual(knownIds);
    expect(await appliedIds(schema)).toEqual(knownIds);
  });

  it("ten concurrent migrate() calls apply each migration once when transactions default to repeatable read", async () => {
    const schema = newSchema();
    const repeatableRead = new Pool({
      connectionString: TEST_DATABASE_URL,
      options: "-c default_transaction_isolation=repeatable\\ read",
    });

    try {
      const setting = await repeatableRead.query("SHOW default_transaction_isolation");
      expect(setting.rows).toEqual([{ default_transaction_isolation: "repeatable read" }]);

      // Every call is left to finish, so that none is still running when the schema is dropped.
      const results = await Promise.allSettled(
        Array.from({ length: 10 }, () => migrate(repeatableRead, schema)),
      );

      expect(results.filter((result) => result.status === "rejected")).toEqual([]);
      const applied = results.flatMap((r) => (r.status === "fulfilled" ? r.value.applied : []));
      expect(applied.sort()).toEqual(knownIds);
      expect(await appliedIds(schema)).toEqual(knownIds);
    } finally {
      await repeatableRead.end();
    }
  });

  it("rolls back a failing migration and leaves nothing recorded", async () => {
    const schema = newSchema();
    // A table already in the way makes 0002 fail after 0001 has run.
    await pool.query(`CREATE SCHEMA "${schema}"`);
    await pool.query(`CREATE TABLE "${schema}".cron_state (code TEXT)`);
    const { recorded } = recordingPool();

    await expect(migrate(recorded, schema)).rejects.toMatchObject({ code: "42P07" });

    expect(await relationExists(schema, "schema_migrations")).toBe(false);
    expect(await relationExists(schema, "jobs")).toBe(false);
    expect(recorded.idleCount).toBe(recorded.totalCount);

    // Neither the lock nor an open transaction is left behind.
    await pool.query(`DROP TABLE "${schema}".cron_state`);
    await expect(migrate(pool, schema)).resolves.toEqual({ applied: knownIds });
  });

  it("leaves no schema behind when the run that created it fails", async () => {
    const schema = newSchema();
    const last = migrationsSql(schema).at(-1)!;
    const { recorded } = recordingPool((text) => (text === last.sql ? "SELECT 1/0" : text));

    await expect(migrate(recorded, schema)).rejects.toMatchObject({ code: "22012" });

    const { rows } = await pool.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [schema]);
    expect(rows).toEqual([]);
  });

  it("propagates a failing read that does not mean nothing is applied", async () => {
    const schema = newSchema();
    await pool.query(`CREATE SCHEMA "${schema}"`);
    await pool.query(`CREATE TABLE "${schema}".schema_migrations (name TEXT)`);
    const { recorded, statements } = recordingPool();

    await expect(migrate(recorded, schema)).rejects.toMatchObject({ code: "42703" });

    expect(statements).toHaveLength(1);
  });

  it("reads an invalid schema name error as nothing applied", async () => {
    const schema = newSchema();
    const { recorded } = recordingPool();
    const read = vi.spyOn(recorded, "query").mockImplementationOnce(() => {
      return Promise.reject(Object.assign(new Error("schema does not exist"), { code: "3F000" }));
    });

    await expect(migrate(recorded, schema)).resolves.toEqual({ applied: knownIds });
    expect(read).toHaveBeenCalledOnce();
  });

  it("applies nothing and does not fail when schema_migrations holds an id this build does not know", async () => {
    const schema = newSchema();
    await migrate(pool, schema);
    await pool.query(`INSERT INTO "${schema}".schema_migrations (id) VALUES ($1)`, ["9999_future"]);
    const { recorded, statements } = recordingPool();

    await expect(migrate(recorded, schema)).resolves.toEqual({ applied: [] });

    expect(statements).toHaveLength(1);
  });
});
