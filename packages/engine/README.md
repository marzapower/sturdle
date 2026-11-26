# @sturdle/engine

A durable background-job engine: queues, workers, retries with exponential backoff, durable
steps (memoized `step.run`), suspend/resume (`step.sleep`/`step.sleepUntil`), cron scheduling
with persisted state, keyed concurrency limits, and a dead letter queue — all storage-agnostic
behind a small `DatabaseAdapter` interface.

This package has no dependency on any specific host, ORM, or vendor SDK. It ships an
in-memory `DatabaseAdapter` for tests; a production-grade Postgres adapter lives in the sibling
`@sturdle/postgres` package. What the engine guarantees, and what it does not, is written in
[the guarantees page](https://github.com/marzapower/sturdle/blob/master/docs/guarantees.md).

## Usage

```ts
import { Engine, InMemoryAdapter, JobRegistry } from "@sturdle/engine";

JobRegistry.register({
  name: "Send welcome email",
  event: "email/send",
  func: async (ctx) => {
    await ctx.step.run("send", async () => {
      // ...
    });
  },
});

const engine = new Engine({ databaseAdapter: new InMemoryAdapter() });
await engine.start();
await engine.addJob("email/send", { to: "user@example.com" });
```

The signal that work is overdue (`engine.lag`, under "Telemetry") reaches you only through an
`onEvent` listener: without one, nothing checks for it or logs it.

## Modes

| Mode                   | What advances the work                                              | `engine.start()`                                                            |
| ---------------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `standalone` (default) | A loop in your process: one pass, 50 ms pause, the next             | Connects, migrates, starts the loop                                         |
| `on-demand`            | Your calls to `engine.tick()`; the engine starts no loop of its own | Connects and migrates; `tick()` and `addJob()` call it themselves if needed |

The mode is the `mode` option, else the `STURDLE_MODE` environment variable (empty or blank counts
as unset), else `standalone`. Any other value makes the constructor throw. `engine.mode` tells
which one applies.

`engine.gracefullyShutdown()` stops the engine for good: `start()` rejects afterwards. How long it
can take, and what happens to the jobs in flight, is under
[When the process dies](https://github.com/marzapower/sturdle/blob/master/docs/guarantees.md#when-the-process-dies).

## `tick()`

For `on-demand` mode, where something outside the engine (a scheduled request, say) wakes it:

```ts
const engine = new Engine({ databaseAdapter, mode: "on-demand" });

await engine.addJob("email/send", { to: "user@example.com" }); // starts the engine if needed
const result = await engine.tick({ budgetMs: 20_000 });
```

One tick releases stale jobs, promotes due delayed jobs, fires due crons, then claims and runs jobs
until the engine is idle or less than `tickClaimMarginMs` of the budget is left, waits for the jobs
in flight, and resolves with:

```ts
interface TickResult {
  skipped: boolean; // another tick was running on this engine: this call did nothing itself
  jobs: { completed: number; failed: number; suspended: number }; // how the jobs run ended
  cronsFired: number;
  delayedPromoted: number; // can include jobs another instance moved first
  staleReleased: number; // stale jobs put back in their queue
  budgetExhausted: boolean; // stopped because too little of the budget was left to claim
  hasMore: boolean; // budget exhausted and a queue still had overdue work
}
```

- The budget (`budgetMs`, else `tickBudgetMs`) bounds the claiming and counts from the call. It
  cannot abort a handler: jobs in flight are waited for even past it, so keep it below your
  platform's time limit, with room to spare.
- Once the budget is spent, a job that has completed a new step in this execution is suspended
  before its next new one and resumes on a later tick. A handler with no steps runs to its end.
- `tick()` rejects with a `TickError` (`errors`, and the `partial` result) when part of its own
  work failed, after logging each of those errors; a job whose handler throws is only counted in
  `jobs.failed`. It rejects with the cause itself if the engine cannot start, and for an invalid
  `budgetMs`. In `standalone` mode it always rejects.
- A call made while a tick of the same engine is running returns `skipped: true` at once, and the
  running tick makes one more pass before it ends, budget permitting.
- After a shutdown has been requested it resolves with zero counts.

The tick does not schedule the next one, and an enqueue wakes nothing by itself.
[`@sturdle/serverless`](https://www.npmjs.com/package/@sturdle/serverless) turns `tick()` into an
HTTP handler. Timing, overlap and platform limits are in
[Running without a long-running process](https://github.com/marzapower/sturdle/blob/master/docs/guarantees.md#running-without-a-long-running-process).

## Options

| `EngineOptions`       | Default                           | What it is                                                                              |
| --------------------- | --------------------------------- | --------------------------------------------------------------------------------------- |
| `databaseAdapter`     | required                          | Where jobs are stored                                                                   |
| `queues`              | `default`, concurrency 3          | Queues this engine serves; `concurrency` is per engine instance                         |
| `maxWorkers`          | `10`                              | Jobs this engine instance runs at once                                                  |
| `staleJobsDeadlineMs` | `300_000`                         | Silence after which a `processing` job is given back to its queue                       |
| `cronMaxLatenessMs`   | `3_600_000`                       | How late a cron occurrence may be and still be fired; finite, zero or more              |
| `instanceId`          | `<hostname>-<pid>`                | Name under which this instance claims jobs                                              |
| `mode`                | `STURDLE_MODE`, else `standalone` | `"standalone"` or `"on-demand"`                                                         |
| `tickBudgetMs`        | `50_000`                          | `on-demand`: budget of a tick not given one; above zero                                 |
| `tickClaimMarginMs`   | `5_000`                           | `on-demand`: a tick claims nothing in this last part of its budget (at most half of it) |
| `lagWarningMs`        | `300_000`                         | How long work may be overdue before `engine.lag`; above zero                            |
| `onEvent`             | none                              | Telemetry hook                                                                          |

## Telemetry

The engine never talks to an error tracker or vendor SDK directly. Pass `onEvent` to `Engine`
to observe engine-level events — `job.error`, `job.dropped`, `job.dead-lettered`,
`job.assignment-error`, `hook.error`, `engine.lag` — and forward them to whatever observability
stack the host application uses. The `EngineEvent` type also declares `engine.error`, which nothing
emits today. A listener that throws is logged and the exception goes no further.

```ts
const engine = new Engine({
  databaseAdapter,
  onEvent: (event) => {
    if (event.type === "job.dead-lettered") {
      // report to your error tracker of choice
    }
    if (event.type === "engine.lag") {
      // event.queue has work that has been due for event.ageMs, since event.oldestAt
    }
  },
});
```

`engine.lag` concerns a queue, not a job (`queue`, `ageMs`, `oldestAt`). It is sent when the oldest
overdue work of a queue has waited longer than `lagWarningMs`: in `standalone` checked at the
cadence of `staleJobsDeadlineMs`, in `on-demand` at the start of every tick and after an
`addJob()`, there at most once per `lagWarningMs` and awaited. Without an `onEvent` nothing is
checked.

## Adapters

See `src/database/README.md` for the `DatabaseAdapter` contract and how to implement one. Besides
job storage, an adapter keeps the state of cron jobs (`getCronState`, `initCronState`,
`advanceCronState`, the last of which must be atomic) and answers `getOldestOverdueAt`; their
contracts are documented in `src/database/types.ts`.
