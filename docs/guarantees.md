# Guarantees and limits

What Sturdle promises, what it does not, and where each promise lives in the code. Every
statement below was checked against the sources at the time of writing; the file in
parentheses is where to look when you want to check again. Constants are quoted as they are in
the code, not rounded. There are no benchmarks and no comparisons on this page: where a number
would need a measurement we did not make, it says so.

Versions: `@sturdle/engine` 0.1.0, `@sturdle/postgres` 0.1.0, `@sturdle/serverless` 0.1.0.

## Delivery semantics: at least once

A job runs **at least once**. It can run more than once: after a crash mid-execution, after a
retry, or after a lease expires while the handler is still running (see "When the process
dies"). Nothing in the engine deduplicates executions, so **handlers must be idempotent**, or
must put their side effects inside `step.run` so that a re-execution replays the recorded result
instead of repeating the effect (see "Memoized steps"). A suspended job also starts its handler
again from the top when it resumes: completed steps replay, the code outside steps runs again.

Two things reduce duplicates but do not eliminate them:

- A job is claimed inside one Postgres transaction with `FOR UPDATE ... SKIP LOCKED`, so two
  live workers never take the same job at the same time
  (`packages/postgres/src/adapter.ts`, `dequeueJob`).
- A running job renews a lease with a heartbeat; only a job whose lease is stale is given back
  to the queue (`packages/engine/src/engine/dispatcher.ts`, `createJobHandler`;
  `packages/postgres/src/adapter.ts`, `releaseStaleJobs`).

Exactly-once execution is not offered and is not planned.

## How a job is claimed

Sturdle polls. There is no `LISTEN/NOTIFY`, no push from the database.

- The engine works in **passes** (`Engine.runPass`, `packages/engine/src/engine/engine.ts`):
  release stale work, promote delayed jobs and fire due crons (each only when its interval has
  elapsed), then claim. In `standalone` mode, the default, a loop runs a pass, waits **50 ms**
  (`PASS_INTERVAL_MS`, `packages/engine/src/engine/pass.ts`) and runs the next one. In
  `on-demand` mode passes happen only inside `engine.tick()` (see "Running without a
  long-running process").
- In `standalone` mode too, the stale sweep, delayed-job promotion and crons have no timer of
  their own: they share one pass with claiming and run one after the other, so a slow step delays
  the others.
- The claim step (`Dispatcher.assignAndClaim`, `packages/engine/src/engine/dispatcher.ts`):
  while a worker is free, it asks the registered queues, in priority order, for one job
  (`Queue.getNextJob` → `adapter.dequeueJob`), hands it to a worker and asks again. It stops
  when no queue returns a job or no worker is free, and starts no further claim once 50 ms have
  elapsed; when that limit ends it with a worker still free and jobs still coming, the next pass
  starts without the pause. Once a shutdown has been requested it claims nothing.
- `dequeueJob` is one transaction (`packages/postgres/src/adapter.ts`): a transaction-scoped
  advisory lock per queue (`pg_advisory_xact_lock(hashtext('sturdle:dequeue:<schema>:<queue>'))`),
  then `SELECT ... FROM job_streams ... ORDER BY timestamp ASC FOR UPDATE OF s SKIP LOCKED LIMIT 1`
  joined with the concurrency-key check, then `UPDATE jobs SET status = 'processing',
started_at = now(), updated_at = now(), attempts = attempts + 1`, then the stream row is
  tagged with the consumer name. The attempt counter is incremented **at claim time**, so a
  crash after the claim counts as a failed attempt.
- A queue stops asking when it already has `concurrency` jobs running in this engine instance
  (`packages/engine/src/engine/queue.ts`, `getNextJob`). The default queue is `default`
  with `concurrency: 3` (`packages/engine/src/engine/shared.ts`, `defaultQueues`); the engine
  has `maxWorkers: 10` by default (`packages/engine/src/engine/engine.ts`).

**Latency between enqueue and execution.** By construction, an idle `standalone` engine with a
free worker notices a new job on its next pass, which starts 50 ms after the previous one ended
(once a second a pass also looks at delayed jobs and crons before it claims), plus the time of
one `dequeueJob` transaction. In `on-demand` mode the job waits for the next tick. In the
consumer check that runs in CI (`scripts/consumer-check.sh`: one job, one process, two workers,
Postgres on the same machine) the job went from `createdAt` to `completedAt` in **57 ms** on
2026-11-25, handler included. That is one of three runs on a laptop (the other two also took
57 ms), not a service level; it is here so the mechanism has a number next to it. Under load,
latency is bounded by the number of free workers and by Postgres, not by the pause between
passes.

## Heartbeat and stale recovery

- While a handler runs, the engine renews the job's lease every **30 s**
  (`Dispatcher.heartbeatIntervalMs = 30_000`, `packages/engine/src/engine/dispatcher.ts`). The
  renewal is `UPDATE jobs SET updated_at = now() WHERE id = $1 AND status = 'processing'`
  (`packages/postgres/src/adapter.ts`, `heartbeatJob`). A heartbeat that fails is swallowed
  (`.catch(noop)`); the job keeps running.
- A job is **stale** when it is `processing` and its `updated_at` is older than
  `staleJobsDeadlineMs`, **5 minutes** by default
  (`Engine.defaultStaleJobsDeadlineMs = 5 * 60 * 1000`, `packages/engine/src/engine/engine.ts`;
  configurable through `EngineOptions.staleJobsDeadlineMs`). The cut-off is computed from the
  clock of the process that looks, and `updated_at` is written by the claim and the heartbeat
  from the database clock (`releaseStaleJobs`, `dequeueJob`, `heartbeatJob`,
  `packages/postgres/src/adapter.ts`), so a difference between the two clocks shifts it.
- Looking for stale jobs is a step of the engine's pass (`Engine.releaseStaleWork`). A
  `standalone` engine does it on its first pass and then every `staleJobsDeadlineMs`, so with the
  default a job orphaned by a dead process is picked up again between **5 and 10 minutes** after
  its last heartbeat, and only if some engine instance is alive to look. An `on-demand` engine
  does it on the first pass of every tick, so the job is picked up by the first tick that comes
  after the deadline has passed, however late that tick is.
- What the sweep does (`releaseStaleJobs`, `packages/postgres/src/adapter.ts`): if
  `attempts < max_attempts`, the job goes back to `pending` and its stream row is released for
  any worker to claim; otherwise it is marked `failed` with the error
  `"Job stale - max attempts reached"`. This second path does **not** run the job's
  `onDeadLetter` hook and does **not** emit a `job.dead-lettered` telemetry event, and nothing is
  logged for it; it is visible only in the job row (`status`, `error`, `failed_at`; no
  `completed_at`).

A handler that legitimately runs longer than the deadline is safe as long as its process keeps
heartbeating; the deadline measures silence, not duration.

## When the process dies

- A job that was **claimed but not finished** stays `processing` with a stale `updated_at`
  until the sweep above releases it. Its steps that completed before the crash are replayed on
  the next execution; the step that was running when the process died is re-executed from
  scratch (see "Memoized steps").
- On a **graceful shutdown** (`engine.gracefullyShutdown()`), nothing new is promoted, fired or
  claimed. A job that was claimed as the shutdown came and not yet started is **handed back**:
  suspended until now, without consuming the attempt, so that an engine can claim it again
  (`Dispatcher.handBackBufferedJobs`). If that write fails, the job is left to the sweep.
- Each worker then waits up to **10 s** for its current job (`SHUTDOWN_WAIT_MS = 10_000`,
  `packages/engine/src/engine/shared.ts`), then up to **5 s** more for the job promise to settle
  (`packages/engine/src/engine/worker.ts`, `shutdown`); the dispatcher calls the same method again
  (`Dispatcher.shutdown`), which waits up to **5 s** once more: about 20 s in all. A job still
  running after that is left `processing` and recovered as stale, like a crash.
- The engine then waits at most **10 s** (`SHUTDOWN_WAIT_MS`) for a start or a pass still under
  way, disconnects the adapter, and waits at most **10 s** for that too (`Engine.shutdown`). Each
  time it gives up it logs a warning and goes on; what it left behind, an unanswered query for
  instance, can keep the process alive.
- In `on-demand` mode, a shutdown requested during a tick waits for that tick, and the tick waits
  for its jobs: **there is no upper bound**. (A start or a pass that does not end is given up
  after the 10 s above, and the tick with it.)
- A shutdown is final: `start()` then rejects with `The engine has been shut down`.
- `engine.shutdown()` on its own is final too, in another order: it waits for the start or pass
  under way, then once for each worker (10 s and 5 s), then disconnects. Use one of the two:
  `gracefullyShutdown()` called **after** `shutdown()` never resolves.
- Nothing is lost at **enqueue** time: `addJob` resolves only after the row is written. If the
  process dies between the `jobs` insert and the `job_streams` insert (two separate statements,
  see next section), the job row exists with status `pending` but is never claimed — there is
  no repair for this case today.

## Enqueue is not transactional with your data

`engine.addJob()` runs its own statements on the adapter's pool: an `INSERT INTO jobs` followed
by an `INSERT INTO job_streams` (or `delayed_jobs`), each with `pool.query`, **outside any
transaction** (`packages/postgres/src/adapter.ts`, `enqueueJob`). Even when you construct
`PostgresAdapter` with your own `pg.Pool`, the adapter checks out its own client for these
writes; there is no way to pass the client of a transaction you have open. So:

- If your transaction rolls back after `addJob` resolved, the job still runs.
- If your process dies after your commit and before `addJob`, the job never exists.

If you need "job exists iff my row was committed", write an outbox row in your own transaction
and enqueue from it. A transactional enqueue API is not offered today.

## Connection poolers in transaction mode

The Postgres adapter relies on no session state, so it is written to work behind a
transaction-pooling proxy (PgBouncer in `transaction` mode, some managed poolers). **It has not
been tested behind a real one.**

- `connect()` runs `SELECT 1` and then `migrate()` (`packages/postgres/src/adapter.ts`). When
  every migration this version knows is recorded in `schema_migrations`, `migrate()` is a single
  read that takes no lock (`packages/postgres/src/migrate.ts`).
- Otherwise it opens one transaction on one client (`BEGIN ISOLATION LEVEL READ COMMITTED`),
  takes a **transaction-scoped** advisory lock (`pg_advisory_xact_lock` on
  `sturdle:migrate:<schema>`), reads the applied ids again, applies every pending migration and
  commits; a failure rolls all of it back. Concurrent callers wait for the lock, each holding a
  connection, and then find nothing left to apply. The code sets **no timeout** on that wait.
- `dequeueJob` uses a transaction-scoped advisory lock inside a `BEGIN … COMMIT` on a single
  checked-out client.
- Every other query is a single statement, or a transaction on one checked-out client
  (`packages/postgres/src/adapter.ts`).

## Isolation level

The adapter **requires** Postgres's default isolation level, `READ COMMITTED`. Only the
migration transaction sets it explicitly; every other transaction opens with a plain `BEGIN`, and
every single statement runs at whatever the database or role default is
(`packages/postgres/src/adapter.ts`, `runInTransaction`). With
`default_transaction_isolation` set to `repeatable read`, concurrent calls fail with
`could not serialize access due to concurrent update`: in a run of the adapter's tests on
Postgres 16 with that default (2026-11-25), `advanceCronState` and `dequeueJob` did, and so did
`acquireLock`, which the engine itself does not call. When the error comes from a step of the engine's pass, a `standalone` engine logs it and
carries on, and a tick rejects with a `TickError`. Keep the default for the role the application
connects as.

## Load on Postgres and table growth

Per `standalone` engine instance, when idle (one queue, no jobs):

- every pass (**50 ms** after the previous one ended): one `dequeueJob` transaction per
  registered queue with a free slot — that is `BEGIN`, the advisory lock, the
  `SELECT … SKIP LOCKED`, `COMMIT`, so at most 20 short transactions per second per queue
  (`packages/engine/src/engine/dispatcher.ts`, `assignAndClaim`);
- at most once every **1 s**: one `SELECT` on `delayed_jobs` per queue looking for due jobs
  (`packages/engine/src/engine/engine.ts`, `delayedGateMs`;
  `packages/engine/src/engine/asyncScheduler.ts`, `promoteDue`);
- at most once every **1 s**: one `SELECT` on `cron_state` per registered cron job; a due
  occurrence adds an `UPDATE` and the enqueue (`engine.ts`, `cronGateMs`;
  `packages/engine/src/engine/cronScheduler.ts`, `fireIfDue`);
- every **5 min** (or your `staleJobsDeadlineMs`): the stale sweep, one `SELECT` per queue plus
  one `DELETE` of expired locks (`engine.ts`, `releaseStaleWork`), and, if you passed `onEvent`,
  one more query per queue for `engine.lag` (`engine.ts`, `checkLag`).

An `on-demand` engine queries nothing between calls. A tick that finds nothing to do costs the
`engine.lag` query per queue (if you passed `onEvent`) and one pass: per queue, one `dequeueJob`
transaction, one `SELECT` on `delayed_jobs` and the stale `SELECT`; one `SELECT` on `cron_state`
per cron; one `DELETE` of expired locks. The first use of an instance also connects (`SELECT 1`,
the migration read and a health-check `SELECT 1`). While a tick has jobs in flight and is still
claiming, its passes repeat as in `standalone`; one that runs out of budget adds up to one query
per queue to fill `hasMore`. With `onEvent`, `addJob()` also runs the lag query per queue, at
most once every `lagWarningMs` per instance.

Per job executed: the claim transaction, a read of the job's steps and one of its logs, the
update to `processing`, a read and an `INSERT … ON CONFLICT` of `job_metadata.steps` at each step
start and each step end, the heartbeat every 30 s, the final update to `completed`/`failed`, and
one save of the attempt's steps and logs when it ends
(`packages/engine/src/engine/dispatcher.ts`, `createJobHandler`; logs are not written while the
job runs). Steps and logs are stored as **whole JSONB arrays rewritten on every save**
(`saveJobSteps`, `saveJobLogs`, `packages/postgres/src/adapter.ts`), so a job with many steps or
many log lines costs more per write as it goes.

**There is no automatic cleanup.** Completed and failed jobs, their `job_metadata` (steps and
logs) and their acknowledged `job_streams` rows stay forever, and so does the `cron_state` row of
each cron job code. The only deletions the adapter performs are `deleteJob(id)` when you call it
(cascades to streams, delayed entries and metadata through the foreign keys), the claim of a
delayed job (its `delayed_jobs` row), and released or expired `distributed_locks`
(`releaseLock`, `cleanupExpiredLocks`; that table serves the adapter's lock methods, and the
engine takes no lock in it). The `parent_job_id` foreign key cascades too: deleting a
job also deletes the jobs it created with `step.sendEvent`, and theirs, **whatever their status**
(`packages/postgres/src/migrations/0001_init.sql`). Retention is your job: a periodic
`DELETE FROM "sturdle".jobs WHERE status IN ('completed','failed') AND COALESCE(completed_at,
failed_at) < …` — the cascades do the rest — or a cron job of your own calling
`adapter.deleteJob`. If you use `step.sendEvent`, leave out parents whose children have not
finished. Indexes on `jobs` exist on `queue_name`, `status`, `scheduled_at`, `delay_until`,
`parent_job_id`, `created_at`, `(code, created_at)` and `(concurrency_key, status)`
(`0001_init.sql`).

## Running without a long-running process

The engine runs in one of two modes (`packages/engine/src/engine/engine.ts`, `resolveMode`): the
`mode` option, else the `STURDLE_MODE` environment variable (unset, empty or blank counts as
unset), else `standalone`. Any other value makes the constructor throw.

- `standalone`: the engine's loop runs in your process, inside your Node server or in a separate
  one, and that process must stay up for jobs to run.
- `on-demand`: for platforms that run code only to answer a request. The engine starts no loop;
  work advances only while `engine.tick()` runs. `tick()` and `addJob()` connect and migrate on
  first use, so nothing has to be started at boot. An instance that never ticks only enqueues.

Both modes need Node.js; edge runtimes are not supported. `on-demand` mode is covered by the test
suite and was run with the Next.js example on a local machine. **It has not been run on a
deployment on a serverless platform.**

### What calls the tick

Something outside the engine has to call `engine.tick()`. Typically a scheduler calls a route of
your application — `createTickHandler` of `@sturdle/serverless` turns the tick into a Web
`Request` → `Response` handler behind a shared secret
(`packages/serverless/src/tick-handler.ts`) — and, so that a new job need not wait for the
schedule, the application also calls `engine.tick()` in process after `addJob()`, in its
platform's "run after the response" hook. An enqueue wakes nothing by itself, and a tick never
schedules the next one.

### What a tick does

(`Engine.tick`, `runTick`, `runTickPasses`, `packages/engine/src/engine/engine.ts`.)

It looks for lag (below), then runs passes 50 ms apart; the first one releases stale work,
promotes due delayed jobs, fires due crons and claims. Passes go on until the engine is **idle**
(no job in flight or waiting for a worker, nothing claimed or promoted by the last pass, no job
ended during it) or the budget is nearly spent. The tick then waits for the jobs in flight and
resolves with a `TickResult` (`packages/engine/src/engine/pass.ts`). A job delayed into the
future does not keep a tick alive.

### Budget

- The budget is `tick({ budgetMs })`, else `EngineOptions.tickBudgetMs`, **50 000 ms** by default
  (`Engine.defaultTickBudgetMs = 50_000`). It counts from the call, so the connection and
  migration of a cold start and the lag check use part of it.
- Once less than `tickClaimMarginMs` is left (`Engine.defaultTickClaimMarginMs = 5_000`; never
  counted as more than half the budget), the tick makes one last pass that claims nothing and
  reports `budgetExhausted`.
- The budget bounds the claiming. It **cannot abort a handler**: jobs in flight are waited for
  even past it. Keep the budget below your platform's time limit, with room for what may still be
  running when it ends.
- `hasMore` is true when the budget ran out and, after the jobs in flight ended, some queue still
  had overdue work: a job waiting to be claimed (one held back by a concurrency limit included)
  or a delayed job whose time had come (a yielded one included). Jobs delayed further into the
  future and overdue crons do not count. What is left waits for a later tick.

### Yield at step boundaries

Once the budget is spent, a running job is suspended before its next `step.run`, `step.sleep`,
`step.sleepUntil` or `step.sendEvent` that is not a replay
(`packages/engine/src/engine/dispatcher.ts`, `createJobHandler`, `suspendIfDue`): nothing is
recorded for that step, the job's log gets `Yielding before step '<key>': tick budget spent`, the
attempt is not consumed, and the job is due again at once. A later tick resumes it, replaying the
completed steps. The limits:

- An execution yields only after it has completed at least one new `step.run` or `step.sendEvent`
  since it was claimed (a replay or a failed step does not count). Its first new step therefore
  **starts even past the budget**, and can be cut by the platform's limit.
- Nothing yields while a `step.run` callback is executing, steps called from inside it included.
  This is tracked per execution, so a step called while a parallel `step.run` callback is running
  (a fan-out with `Promise.all`, through a concurrency limiter for instance) counts as nested: such
  a fan-out mostly ignores the budget.
- A handler **with no steps cannot yield**, and neither can one whose execution completes none.
- `standalone` mode has no budget: nothing yields.

### When the platform cuts a tick short

If the function is killed while jobs run, they stay `processing` and are recovered like any
crash: by the first tick that comes more than `staleJobsDeadlineMs` after their last heartbeat.
The attempt counts; if one is left, the step that was running is executed again. **The logs
written during the killed execution are lost** (logs are saved only when an execution ends). A
step, or a handler without steps, that always takes longer than the platform allows is therefore
killed on every attempt and ends up `failed` through the stale sweep, which runs no
`onDeadLetter` and emits no `job.dead-lettered`.

### Precision

Time passes for an `on-demand` engine only while it ticks. A cron occurrence, a `delayUntil`, a
`step.sleep`, a retry backoff and the recovery of an orphaned job all wait for the first tick
after they are due: a retry due in a few seconds becomes "the next tick". Where ticks come only
from a schedule, these are as precise as the schedule is frequent, plus whatever delay the
scheduler adds. Keep the interval below `cronMaxLatenessMs` (one hour by default), or cron
occurrences can be dropped (see "Cron"). A cron more frequent than the ticks fires once for the
occurrences missed between two of them.

### Overlapping ticks

- Ticks on different instances can overlap: job claims, delayed-job promotions, cron occurrences
  and stale releases are each decided in the database (`dequeueJob`, `moveJobToStream`,
  `advanceCronState`, `releaseStaleJobs`, `packages/postgres/src/adapter.ts`). The
  `delayedPromoted` count can include a job another instance moved first.
- One instance runs one tick at a time. A second call returns at once with `skipped: true`, and
  the running tick makes one more full pass before it ends, **budget permitting**; if the running
  tick has already stopped claiming, new work waits for a later one.
- `maxWorkers` and queue `concurrency` are per instance, so instances ticking at the same time
  add up. A job's own `concurrency` limit holds across them (see "Concurrency limits").

### Errors

- A job whose handler throws is not a tick error: it is counted in `jobs.failed` and retried or
  dead-lettered as usual.
- `tick()` rejects with a `TickError` when part of its own work failed, an unreachable database
  for instance. It goes on with the other steps and waits for the jobs in flight first; the error
  carries `errors` and `partial`, a `TickResult` in which the counts of a failed step can be
  missing. Each of those errors is also written to the engine's log.
- It rejects with the cause itself if the engine cannot start (a later call tries again), and
  with an error for an invalid `budgetMs`. In `standalone` mode `tick()` is not available; the
  loop logs the same failures and carries on.
- After a shutdown has been requested, `tick()` resolves with zero counts, `start()` rejects,
  and so does `addJob()` on an engine that had not started by then.

### Noticing wake-ups that stop

`onEvent` receives `{ type: "engine.lag", queue, ageMs, oldestAt }` for each queue whose oldest
overdue work — a job waiting to be claimed, or a delayed one past its time — has been due for
longer than `lagWarningMs`, **5 minutes** by default (`Engine.defaultLagWarningMs = 5 * 60_000`;
`engine.ts`, `checkLag`; `getOldestOverdueAt` in the adapter). It reaches you **only through
`onEvent`**: nothing is logged for it, and without a listener it is not checked.

- `on-demand` checks at the start of every tick, and after an `addJob()`, there at most once per
  `lagWarningMs` per instance, so that the application's own traffic reports a schedule that
  never arrives. That second check is awaited: the first `addJob()` of each new instance waits
  for one query per queue. It cannot make `addJob()` reject; a failure of the check at the start
  of a tick makes the tick reject with a `TickError`.
- `standalone` checks at the cadence of the stale sweep, so a report can come up to
  `staleJobsDeadlineMs` after the threshold is crossed.
- It says that work has waited, not why. A backlog or a concurrency limit raises it while ticks
  arrive normally; so does a schedule less frequent than `lagWarningMs`, for work that was simply
  waiting for the next call, so set the threshold above your interval. After a stale release,
  `ageMs` includes the time the job spent in the dead process.
- **Not covered:** an application that neither ticks nor enqueues reports nothing, and an overdue
  cron is not measured, only jobs are.

### Mixing the two modes

A `standalone` worker and an `on-demand` deployment can share one database and schema. **Both must
register the same jobs**: a job claimed by an instance that has no handler for its code is
dead-lettered at once, without retries (`packages/engine/src/engine/worker.ts`,
`executeJobAsync`). Both also need the queues of every cron job: an instance that lacks one can
claim an occurrence and then fail to enqueue it, which loses it (`Dispatcher.enqueueJob`).

## Cron

- Crons are a step of the engine's pass, run at most once a second
  (`packages/engine/src/engine/engine.ts`, `cronGateMs`;
  `packages/engine/src/engine/cronScheduler.ts`). For each registered cron job it computes the
  latest occurrence at or before now, from the process clock, with `cron-parser` (UTC unless the
  expression starts with `TZ=<zone> `; `packages/engine/src/engine/utils.ts`,
  `getPreviousCronRun`).
- The last occurrence seen is stored per job code, in the `cron_state` table. The **first time**
  an engine sees a cron it stores "now" and fires nothing: a cron never fires for an occurrence
  older than that first sight.
- A newer occurrence is claimed with one conditional update
  (`UPDATE cron_state … WHERE code = $1 AND last_occurrence < $2`, `advanceCronState` in
  `packages/postgres/src/adapter.ts`), and the instance whose update changes the row enqueues the
  job. Of several instances of this version, **at most one fires** a given occurrence, even if
  their clocks disagree, because the stored value only moves forward. The clocks still decide
  when: an instance whose clock is ahead fires early by that much. (A rolling deploy from an
  earlier version is the exception: see the end of this section.)
- A job is enqueued **after** its occurrence, never before it by the clock of the instance that
  fires it, and then waits for a free worker like any job. In `standalone` mode that is within
  about a second (the interval above, plus the pass); in `on-demand` mode, on the first tick
  after the occurrence.
- **Several missed occurrences count as one**: only the latest fires.
- **Lateness is bounded.** An occurrence found more than `cronMaxLatenessMs` after its time —
  **one hour** by default (`CronScheduler.defaultMaxLatenessMs = 60 * 60_000`; configurable
  through `EngineOptions.cronMaxLatenessMs`) — is recorded as seen, not fired, and logged as a
  warning. So a cron missed during a deploy fires late, once; if even the latest missed
  occurrence is older than the bound, nothing fires until the next one.
- The claim and the enqueue are **two operations**. If the process dies between them, or the
  enqueue fails, that occurrence is lost: it is not tried again.
- The state is keyed by job code. Changing the expression of an existing cron can fire it right
  away, if the new expression has an occurrence that is later than the stored one, already past
  and within the bound.
- Daylight saving time: an occurrence that falls in the hour skipped in spring fires once, at the
  moved time (02:30 `Europe/Rome` fires at 03:30); one in the hour repeated in autumn fires
  twice.
- A cron job's payload is always `{}` (`engine.ts`, the `enqueue` given to `CronScheduler`). A
  `payloadSchema` on a cron definition would validate that empty object on every run; leave it
  out.

**This is a change.** Earlier code enqueued a job when its next occurrence fell within the coming
second, so possibly up to one second **before** it; instances deduplicated each occurrence with a
lock in `distributed_locks`; and an occurrence that came due while no instance was running was
skipped. Now a job is not enqueued before its occurrence, and a missed one fires late, once,
within the bound above. **While instances of the earlier and of this version run against one
database**, as during a rolling deploy, neither sees the other's claim, and **an occurrence can
fire twice**.

## Payload and log size

- The payload is stored as `JSONB` in `jobs.payload` (`0001_init.sql`). The engine imposes **no
  size limit** of its own; Postgres will reject a `jsonb` value above its TOAST limit (in
  practice hundreds of megabytes), and long before that every claim, every status update and
  every console read pays for the payload size. Keep payloads small and put big data in your own
  tables, referenced by id.
- The payload must be a JSON object (`Payload = Record<string, unknown>`,
  `packages/engine/src/types.ts`). If the job declares a `payloadSchema` (zod), the payload is
  validated before the handler runs; an invalid payload is dead-lettered immediately, without
  retries (`packages/engine/src/engine/worker.ts`, `executeJobAsync`).
- Step results are stored as `JSON.parse(JSON.stringify(result))`, and that is what a replay
  returns (`packages/engine/src/engine/dispatcher.ts`, `step.run`; the run that produced the
  result gets the value itself). A result that cannot make that round trip as a whole
  (`undefined`, a function, a cyclic structure) is stored as the string `"[<typeof>]"`. Inside an
  object or an array JSON's rules apply silently: a property holding `undefined` or a function is
  dropped (in an array it becomes `null`), and a `Date` comes back as a string.
- Logs written through `ctx.logger` and the engine's own lines for the job are buffered in memory
  while the handler runs and saved as one JSONB array when the execution ends, whether it
  completes, fails or suspends (`packages/engine/src/logger.ts`, `JobLogger`); there is **no cap**
  on their number or length, and they are not visible until that save. A handler that logs in a
  tight loop grows `job_metadata.logs` without bound and its own memory with it.

## Memoized steps and replay

- `ctx.step.run(name, fn)` runs `fn`, then writes the step with its result to
  `job_metadata.steps` and **awaits that write** before returning; only after the write is
  durable does the step count as done (`packages/engine/src/engine/dispatcher.ts`, `step.run`).
- On a later execution of the same job (retry, resume after a `sleep` or a yield, recovery
  after a crash), the handler runs from the top again; each `step.run` whose key already has a
  `completed` record returns the stored result without calling `fn`. Steps recorded as `running`
  (the process died inside them) or `failed` are executed again.
- Step keys are the name plus an occurrence counter (`send`, `send:2`, `send:3` …), so the same
  name can be used in a loop, **as long as the sequence of step calls is deterministic**. Code
  before or between steps re-runs on every execution; branching on time, randomness or external
  state changes which step keys are produced and breaks the replay.
- A replayed step is recorded as a zero-duration trace pointing at the attempt that really ran
  it (`replayedFrom`), which is what the console timeline shows.
- Anything outside a `step.run` is not memoized. An email sent directly in the handler body is
  sent again on every retry and every resume.

## Retries and dead letter

- Default `maxAttempts` is **3**, settable per enqueue (`engine.addJob(code, payload,
{ maxAttempts })`; `packages/engine/src/engine/queue.ts`, `enqueueJob`).
- After a failed attempt the job is delayed by `min(1000 ms × 2^(attempt−1) + jitter, 5 min)`
  with jitter uniform in `[0, 1000 ms)` (`calculateExponentialBackoff`,
  `packages/engine/src/engine/dispatcher.ts`): about 1 s, 2 s, 4 s, 8 s … capped at 5 minutes.
- An error whose `name` is `"NonRetriableError"` is dead-lettered on the spot; so is a job whose
  code has no handler registered on the instance that claimed it, and a job whose payload fails
  its schema.
- In `on-demand` mode a retry runs on a tick that comes after its delay.
- Dead letter is a **status** (`failed`) plus `metadata.deadLetter = { at, reason }` and the
  attempt history on the same row, not a separate table. The `onEvent` hook receives
  `job.dead-lettered`. The `onDeadLetter` hook of the job definition runs, after the row is
  marked, only when the handler's own failure dead-letters the job (last attempt, or
  `NonRetriableError`; `createJobHandler`): **not** for a missing handler or an invalid payload
  (`packages/engine/src/engine/worker.ts`), and not on the stale-sweep path above. Re-running a
  dead-lettered job is a manual enqueue of a new job.

## Sleep granularity

- `step.sleep(name, ms)` and `step.sleepUntil(name, date)` do not block a worker: they record
  the step, move the job to `delayed` with `delay_until`, and unwind the handler
  (`JobSuspended`, `packages/engine/src/engine/dispatcher.ts`). A suspension does not consume an
  attempt: `suspendJob` gives back the one counted at claim time
  (`packages/postgres/src/adapter.ts`).
- Due delayed jobs are moved back to the queue by a step of the engine's pass that runs at most
  once every **1 s** (`packages/engine/src/engine/engine.ts`, `delayedGateMs`;
  `packages/engine/src/engine/asyncScheduler.ts`), and claimed from there. In `standalone` mode a
  sleep therefore wakes **between 0 and about 1 s late**, plus queueing time if no worker is
  free; in `on-demand` mode, on a tick that comes after it is due. Sleeps shorter than a second
  are not meaningful; `ms <= 0` and a past `date` return without suspending (except in a tick
  past its budget, where they can yield like any other step).
- `delayed_jobs.execute_at` is a `timestamptz(3)`; promotion compares it with the **database
  clock** (`execute_at <= now()` in `getReadyDelayedJobs`), so instances with different clocks
  agree on when a job is due. The overdue check behind `engine.lag` and `hasMore` compares it
  with the process clock instead (`getOldestOverdueAt`).
- The same scan applies to `addJob(..., { delayUntil })` and to retry backoff.

## A suspension stands whatever the handler does

`step.sleep`, `step.sleepUntil` and a tick's yield suspend a job by throwing `JobSuspended`
through the handler (`packages/engine/src/engine/dispatcher.ts`, `createJobHandler`).

- Catching that exception does not cancel the suspension: nor does catching it inside a
  `step.run` callback, or collecting it with `Promise.allSettled`. When the handler ends, the job
  is suspended and the attempt is not consumed. What the handler returned is discarded; an error
  it throws afterwards is logged on the job and does not fail it. This applies in both modes, and
  is a change: a handler that caught a `step.sleep` used to carry on, and its job could complete
  without having slept, or fail the attempt.
- After the suspension **no new step starts**: a step that is not a replay throws the same
  suspension again, after a macrotask. Code outside steps, the rest of a `catch` block for
  instance, still runs. A `step.run` callback already executing is not interrupted, and while one
  is executing, steps called anywhere in that execution still start, a parallel branch of a
  `Promise.all` included.
- With several sleeps in parallel the first one to suspend sets the wake time, and those already
  recorded count as done when the job resumes.
- A `step.sleep` inside a `step.run` callback suspends in the middle of it: unless the callback
  catches the exception, the outer step is recorded as `failed` and runs again on resume.
- The exception is timing: if the handler returns before the sleep has thrown — a `step.sleep`
  that is not awaited, or one that lost a `Promise.race` against work that finished first — the
  job can complete without sleeping. Do not race a sleep, ignore it or leave it un-awaited.
- **Never retry a step in an unbounded loop that catches every error.** After a suspension the
  loop never ends: the job stays `processing`, holding a worker and renewing its lease, and a
  tick waiting for it does not resolve.

## Concurrency limits

- A global limit per task (`concurrency: 5`) or a limit per payload key (`concurrency: { limit:
1, key: "orderId" }`) is enforced **at claim time, in the database**, across every instance:
  the candidate query counts the other jobs holding the same `concurrency_key` that have started
  and are not terminal (`packages/postgres/src/adapter.ts`, `dequeueJob`;
  `packages/engine/src/engine/concurrency.ts`). The per-queue advisory lock makes that count
  read-consistent between concurrent claims.
- A suspended job (sleeping, yielded or waiting for a retry) has started and is not terminal, so
  it **keeps holding its key** until it completes or fails: under a limit of 1, a job that sleeps
  for a day blocks its key for that day.
- A job left `processing` by a dead process keeps holding its key until the stale sweep
  releases it (see "Heartbeat and stale recovery"). Keyed limits are therefore "at most N running,
  or N minus the orphans, until recovery".
- Queue `concurrency` (how many jobs of that queue one instance runs at once) is per engine
  instance, not global; run two instances and you get twice that.

## What this page does not say

It gives no throughput figure, no p99 and no comparison with other systems, because none was
measured on published code. When a measurement exists it will be added here with the date, the
hardware and the command that produced it.
