import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { Pool, PoolClient } from "pg";

import { assertValidSchemaName, DEFAULT_SCHEMA } from "./schema-name.js";

const migrationsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "migrations");

// Ordered list of migration ids: each one is a file `<id>.sql` under src/migrations/.
const MIGRATION_IDS = ["0001_init", "0002_cron_state"] as const;

// What reading `schema_migrations` fails with before anything was ever applied: undefined_table
// and invalid_schema_name.
const NOTHING_APPLIED_CODES = new Set(["42P01", "3F000"]);

export interface MigrationFile {
  id: string;
  sql: string;
}

export interface MigrateResult {
  applied: string[];
}

/**
 * Returns the DDL for every migration with the "{{schema}}" placeholder resolved to the given
 * schema, in application order. Pure and side-effect free — used both by `migrate()` and for
 * exporting the DDL (e.g. to hand to a DBA, or to apply through a different tool).
 */
export function migrationsSql(schema: string = DEFAULT_SCHEMA): MigrationFile[] {
  assertValidSchemaName(schema);

  return MIGRATION_IDS.map((id) => {
    const raw = readFileSync(path.join(migrationsDir, `${id}.sql`), "utf8");
    return { id, sql: raw.replaceAll("{{schema}}", schema) };
  });
}

async function readAppliedIds(db: Pool | PoolClient, schema: string): Promise<Set<string>> {
  const { rows } = await db.query<{ id: string }>(`SELECT id FROM "${schema}".schema_migrations`);
  return new Set(rows.map((row) => row.id));
}

/**
 * Applies every migration that has not run yet against `schema`. It relies on no session state, as
 * required behind a transaction-mode connection pooler.
 *
 *   1. One read of `schema_migrations` through the pool, with no lock. If every migration this
 *      build knows is recorded there, that is the whole call; other recorded ids are ignored. A
 *      missing table or schema means nothing is applied yet; any other error propagates.
 *   2. Otherwise one `READ COMMITTED` transaction, on one client, takes
 *      `pg_advisory_xact_lock(hashtext('sturdle:migrate:'||schema))`, so a concurrent `migrate()`
 *      call (this process or another) waits for it to end.
 *   3. Inside that transaction the schema and the `schema_migrations` bookkeeping table are created
 *      if missing, the applied ids are read again, and each pending migration is applied and
 *      recorded.
 *   4. It all commits together, or a failure rolls all of it back. The lock ends with the
 *      transaction, and the client is always released: to be discarded if the rollback failed too.
 *
 * Idempotent: running it twice (sequentially or concurrently) applies each migration once.
 */
export async function migrate(pool: Pool, schema: string = DEFAULT_SCHEMA): Promise<MigrateResult> {
  assertValidSchemaName(schema);

  const recorded = await readAppliedIds(pool, schema).catch((error: { code?: string }) => {
    if (error.code && NOTHING_APPLIED_CODES.has(error.code)) return new Set<string>();
    throw error;
  });
  if (MIGRATION_IDS.every((id) => recorded.has(id))) return { applied: [] };

  const client: PoolClient = await pool.connect();
  let unusable: Error | undefined; // why the transaction could not be ended, if it could not

  try {
    // Whatever the server or role default is, each statement must see what was committed before it:
    // under repeatable read, a call that waited for the lock would not see what its holder applied.
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`sturdle:migrate:${schema}`]);
    await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    await client.query(
      `CREATE TABLE IF NOT EXISTS "${schema}".schema_migrations (
         id TEXT NOT NULL PRIMARY KEY,
         applied_at TIMESTAMPTZ(3) NOT NULL DEFAULT now()
       )`,
    );

    // Read again: another caller may have applied them while this one waited for the lock.
    const alreadyApplied = await readAppliedIds(client, schema);

    const applied: string[] = [];
    for (const migration of migrationsSql(schema)) {
      if (alreadyApplied.has(migration.id)) continue;

      await client.query(migration.sql);
      await client.query(`INSERT INTO "${schema}".schema_migrations (id) VALUES ($1)`, [
        migration.id,
      ]);
      applied.push(migration.id);
    }

    await client.query("COMMIT");
    return { applied };
  } catch (error) {
    await client.query("ROLLBACK").catch((rollbackError: Error) => {
      unusable = rollbackError;
    });
    throw error;
  } finally {
    // Released with an error, the client is discarded: it may still be inside the transaction.
    client.release(unusable);
  }
}
