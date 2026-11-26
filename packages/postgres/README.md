# @sturdle/postgres

A `PostgresAdapter` for `@sturdle/engine`'s `BaseDatabaseAdapter`, built directly on the `pg`
driver — no ORM. It stores jobs, streams, delayed jobs, per-job metadata (logs/steps), cron state
and distributed locks in a dedicated, app-managed Postgres schema, and ships its own SQL
migrations. It requires Postgres's default `READ COMMITTED` isolation level (see below).

## Usage

```ts
import { PostgresAdapter } from "@sturdle/postgres";
import { Engine } from "@sturdle/engine";

const adapter = new PostgresAdapter({
  connectionString: process.env.DATABASE_URL,
  // schema: "sturdle", // optional, this is the default
});

const engine = new Engine({ databaseAdapter: adapter });
await engine.start(); // calls adapter.connect() internally, which runs the migrations
```

You can also hand the adapter an existing `pg.Pool` instead of a connection string:

```ts
import { Pool } from "pg";
import { PostgresAdapter } from "@sturdle/postgres";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const adapter = new PostgresAdapter({ pool });
```

When a `pool` is passed in, the adapter never owns it: `disconnect()` leaves it open. When only a
`connectionString` is given, the adapter creates and owns the pool, and `disconnect()` closes it.

## Options

```ts
interface PostgresAdapterOptions {
  pool?: Pool; // reused as-is; disconnect() never closes it
  connectionString?: string; // required when `pool` is absent
  schema?: string; // default "sturdle"; must match /^[a-z_][a-z0-9_]*$/
}
```

The `schema` option lets multiple independent deployments (or a test suite) share one Postgres
database without colliding: every table, enum and advisory-lock key is qualified with it.

## Migrations

`connect()` runs `SELECT 1` and then `migrate()`; you don't normally need to call `migrate()`
yourself. It is safe to call from multiple processes/instances at once:

- When every migration this version knows is recorded in `schema_migrations`, it is a single read
  of that table, with no lock.
- Otherwise it opens one `READ COMMITTED` transaction on one client, takes a transaction-scoped
  advisory lock (`pg_advisory_xact_lock(hashtext('sturdle:migrate:<schema>'))`), creates the schema
  and the `schema_migrations` bookkeeping table if missing, reads the applied ids again, applies
  every pending migration and commits. A failure rolls the whole run back.
- A concurrent `migrate()` call that finds work to do waits for that lock, holding a connection,
  then finds nothing left to apply. The adapter sets no timeout on the wait.

```ts
// On an empty schema:
const { applied } = await adapter.migrate(); // { applied: ["0001_init", "0002_cron_state"] }
```

To get the plain DDL (e.g. to hand to a DBA, or apply through a different tool) without touching a
database, use the standalone export:

```ts
import { migrationsSql } from "@sturdle/postgres";

for (const { id, sql } of migrationsSql("sturdle")) {
  console.log(id, sql);
}
```

Migration files live in `src/migrations/*.sql`, versioned and applied in order; each one contains
a `{{schema}}` placeholder that gets substituted with the configured schema name before it runs.

## Tables

All under the configured schema: `jobs`, `job_streams`, `delayed_jobs`, `job_metadata`,
`cron_state` (for each cron job code, the last occurrence the engines have seen),
`distributed_locks`, plus the `job_status` enum and the `schema_migrations` bookkeeping table.
`distributed_locks` serves the adapter's `acquireLock` / `releaseLock` methods: the engine takes no
lock in it, and only sweeps its expired rows. Job
ids (and every other table's `id` column) are `text`, generated application-side with
`crypto.randomUUID()` — there is no database-side id generator to depend on. Every timestamp column
is `timestamptz(3)`. Foreign keys cascade on delete, the one from a job to the job that created it
included: deleting a parent job deletes its child jobs.

## Connection poolers (PgBouncer, RDS Proxy, ...)

The adapter relies on no session state, so it is written to work behind a transaction-pooling proxy
(PgBouncer in `transaction` mode, for instance). **It has not been tested behind a real one.**

- `migrate()` and `dequeueJob` serialize with **transaction-scoped** advisory locks
  (`pg_advisory_xact_lock`), inside a `BEGIN … COMMIT` on one checked-out client; the lock ends
  with the transaction.
- Every other query is a single statement, or a transaction on one checked-out client.
- `connect()` migrates over the same pool: there is no separate migration step.

On a serverless platform each application instance holds its own pool. Consider passing the adapter
a `pool` with a small `max`.

## Isolation level

The adapter assumes the default isolation level, `READ COMMITTED`: apart from the migration
transaction, it does not set one. With `default_transaction_isolation` set to `repeatable read` on
the database or the role, concurrent calls such as `dequeueJob` and `advanceCronState` fail with
`could not serialize access due to concurrent update` (and so does `acquireLock`, which the engine
does not call).

## Tests

Integration tests (`test/*.test.ts`) run against a real Postgres and are skipped when
`TEST_DATABASE_URL` is not set. Each test file creates its own randomly-named schema
(`sturdle_test_<random>`) and drops it in `afterAll`, so test runs never collide with each other or
with a real deployment.

```bash
TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/sturdle_test pnpm exec vitest run packages/postgres
```
