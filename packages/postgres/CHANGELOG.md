# @sturdle/postgres

## 0.2.0

### Minor Changes

- 8c33751: First public release.

  - `@sturdle/engine`: the job engine — queues, workers, retries with exponential backoff,
    memoized `step.run`, `step.sleep` / `step.sleepUntil`, `step.sendEvent`, cron, global and
    keyed concurrency limits, dead letter, the `onEvent` telemetry hook and an in-memory adapter
    for tests.
  - `@sturdle/postgres`: the Postgres storage adapter on the raw `pg` driver, with a dedicated
    schema (`sturdle` by default) and self-applying versioned migrations.
  - `@sturdle/ui`: the console design tokens (`styles/tokens.css`) and the presentational
    dashboard components.

- 760bffa: On-demand mode: the engine can run without a long-running process.

  - `@sturdle/engine`: `mode: "on-demand"` (or `STURDLE_MODE=on-demand`) starts no loop, and
    `engine.tick()` advances the work within a time budget, resolving with a `TickResult` or
    rejecting with a `TickError`. A running job can be suspended at a step boundary once the budget
    is spent. New options `mode`, `tickBudgetMs`, `tickClaimMarginMs`, `lagWarningMs` and
    `cronMaxLatenessMs`; new exports `TickError`, `TickResult`, `EngineMode` and
    `getPreviousCronRun`. This mode has been run locally, not on a deployment on a serverless
    platform.
  - `@sturdle/serverless`: new package. `createTickHandler` turns `engine.tick()` into a Web
    `Request` → `Response` handler protected by a shared secret.
  - `@sturdle/postgres`: `migrate()` no longer relies on a session-level advisory lock, so it is
    written to work behind a transaction-mode connection pooler (not tested behind a real one). With
    nothing pending it is one lock-free read; otherwise every pending migration is applied in one
    transaction. A new migration, `0002_cron_state`, adds the `cron_state` table and is applied on
    the next `connect()`.

  Breaking for anyone who implements `DatabaseAdapter` (or extends `BaseDatabaseAdapter`) themselves:
  four new mandatory methods, `getCronState`, `initCronState`, `advanceCronState` (which must claim an
  occurrence atomically) and `getOldestOverdueAt`. Their contracts are in the interface.

  The Postgres adapter requires the default `READ COMMITTED` isolation level: under a
  `repeatable read` default, concurrent claims of jobs and of cron occurrences fail with
  serialization errors.

  Changes in behaviour for existing users (the new behaviour holds in both modes):

  - **Cron.** Before: a job was enqueued when its next occurrence was within the coming second, so
    possibly just before it; instances deduplicated each occurrence with a lock; and an occurrence
    that came due while no instance was running was skipped. Now: the last occurrence seen is stored
    per job code; a job is enqueued after its occurrence; a missed occurrence, during a deploy for
    instance, fires late, once, if it is at most one hour old (`cronMaxLatenessMs`), and several
    missed ones count as one. Nothing fires the first time a cron is seen, the upgrade included.
    Changing the expression of an existing cron can fire it right away. While instances of the
    previous and of this version run against one database, as in a rolling deploy, they do not see
    each other's claims and **an occurrence can fire twice**. A running engine now reads `cron_state`
    about once a second for each registered cron.
  - **A suspension cannot be swallowed.** Before: a handler that caught the exception thrown by
    `step.sleep` or `step.sleepUntil` carried on. With the sleep in a `try`/`catch` (also inside a
    `step.run` callback), collected with `Promise.allSettled`, raced with `Promise.race` against
    slower work and the rejection caught, or not awaited but given a `catch`, the job could complete
    without having slept; if the handler threw something else after catching it, the attempt failed.
    Now: the job is suspended whatever the handler does, without consuming an attempt, and no new
    step starts after the suspension (except while a `step.run` callback is still executing in
    parallel). Unchanged: a job can still complete without sleeping when the handler returns before
    the sleep has thrown (an un-awaited sleep and an immediate return, or a race won by an already
    settled promise). A loop that retries a step whatever it throws now never ends once a suspension
    has happened: check handlers that catch around steps.
  - **Engines in one process no longer interfere.** Before: they shared one event bus, so they could
    hand jobs to each other's workers, counted each other's jobs, and `gracefullyShutdown()` on one
    stopped all of them. Now the event bus, the workers and the counters belong to each engine, and
    one shuts down alone. Job definitions are still process-wide (`JobRegistry`): every engine in a
    process schedules every registered cron, and runs whatever registered job it finds on its queues.
  - **Jobs claimed as a shutdown comes.** Before: a job claimed while a graceful shutdown was starting
    could be left `processing` without ever running, its attempt counted, until the stale sweep. Now
    nothing is claimed once a shutdown has been requested, and a job claimed and not started is handed
    back, claimable again, without consuming the attempt.
  - **Shutdown is bounded.** `shutdown()` waits at most 10 seconds for a start or a pass under way,
    and at most 10 seconds for the database to disconnect, logging a warning when it gives up (the
    workers keep their own bounds for jobs in flight; an `on-demand` shutdown during a tick still
    waits for the tick's jobs). `shutdown()` called on its own now also ends the engine's loop; before,
    its timers kept running.
  - **No start after a shutdown.** `start()` now rejects with `The engine has been shut down` once a
    shutdown has been requested. Before, it tried to connect again.
  - **New event `engine.lag`.** An `onEvent` listener can now receive it, in `standalone` mode too,
    when work has been overdue for more than `lagWarningMs` (default 5 minutes). Code that switches
    exhaustively over `EngineEvent` types needs the new case.

### Patch Changes

- Updated dependencies [8c33751]
- Updated dependencies [760bffa]
  - @sturdle/engine@0.2.0
