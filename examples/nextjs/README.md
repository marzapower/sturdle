# Sturdle in a Next.js app

A minimal Next.js (App Router) app that registers one job, enqueues it from a route handler and
runs it. It works in both of the engine's modes, picked with the `STURDLE_MODE` environment
variable:

| `STURDLE_MODE`                             | What runs the jobs                                                                                  | What it needs                                                                       |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `standalone` (default, also empty / unset) | A worker polling Postgres inside the Next.js server process                                         | A long-running Node process: nothing runs while `next dev` / `next start` is down   |
| `on-demand`                                | A "tick" (`engine.tick()`): from a scheduled call to `/api/sturdle/tick`, and right after enqueuing | Something that calls that route on a schedule; no process has to stay up in between |

Both run on the Node.js runtime; the edge runtime is not supported. What the engine guarantees is
written in [`docs/guarantees.md`](../../docs/guarantees.md).

What is in here:

| File                            | Role                                                                                               |
| ------------------------------- | -------------------------------------------------------------------------------------------------- |
| `jobs/email-send.ts`            | The job `email/send`, registered with `JobRegistry.register`, two `ctx.step.run` steps             |
| `lib/engine.ts`                 | `Engine` + `PostgresAdapter` from `DATABASE_URL`, one instance per process                         |
| `instrumentation.ts`            | `standalone` only: starts the worker once when the server boots (Node runtime only)                |
| `app/api/enqueue/route.ts`      | `POST /api/enqueue` → `engine.addJob("email/send", …)`; in `on-demand`, then ticks                 |
| `app/api/sturdle/tick/route.ts` | `on-demand`: `GET` / `POST /api/sturdle/tick` runs one tick, for callers holding `CRON_SECRET`     |
| `vercel.json`                   | `on-demand` on Vercel: a schedule calling the tick route every minute; on Hobby use `*/15 * * * *` |
| `docker-compose.yml`            | A Postgres 16 for the example                                                                      |

## Steps

These run the default, `standalone` mode. Measured from the root of a clone of this repository.

1. Start Postgres:

   ```bash
   cd examples/nextjs
   docker compose up -d --wait
   ```

   If port 5432 is taken on your machine: `DB_PORT=5439 docker compose up -d --wait`, and use
   that port in step 2.

2. Configure the connection:

   ```bash
   cp .env.example .env     # DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/sturdle_example
   ```

3. Install and build the workspace packages the example depends on (from the repository root):

   ```bash
   cd ../..
   corepack enable
   pnpm install
   pnpm build
   ```

4. Start the app. The worker starts with it and applies the engine's migrations on first boot:

   ```bash
   pnpm --filter example-nextjs dev
   ```

   The log shows `[sturdle] engine started (standalone)`.

5. Enqueue a job:

   ```bash
   curl -X POST http://localhost:3000/api/enqueue \
     -H 'content-type: application/json' \
     -d '{"to":"someone@example.com","subject":"Hello"}'
   ```

   The response carries the job id; the server log shows the two steps running
   (`[email/send] sending …`, `[email/send] recorded …`). The job's row, steps and logs are in
   the `sturdle` schema of `sturdle_example`.

**Measured: first job in 20 seconds on 2026-09-28** — wall clock from `docker compose up` to the
job's last step logged, the five steps above run back to back by a script on a macOS laptop with
the Postgres image already pulled and the pnpm store warm (`pnpm install` took 1 s). A person
following the steps at reading pace, with a cold pnpm store and the image to pull, will take
longer; that time has not been measured by hand yet.

## Running it in `on-demand` mode

Follow steps 1 to 3 above, then:

1. In `.env`, set the mode and a secret of your own (`openssl rand -hex 32` prints one):

   ```bash
   STURDLE_MODE=on-demand
   CRON_SECRET=<a long random string>
   ```

2. Start the app with `pnpm --filter example-nextjs dev`. Nothing starts at boot: the first
   request that needs the engine connects, applies the migrations if needed and logs
   `[sturdle] engine started (on-demand)`. No timer polls the database.

3. Enqueue a job with the `curl` of step 5 above. The route responds, then runs a tick in the same
   process (`after()` from `next/server`, with a 10 second budget), and the server log shows the
   two steps running.

4. Call the tick route yourself, as a schedule would (`next dev` runs no schedule):

   ```bash
   export CRON_SECRET=<the value in .env>
   curl -H "Authorization: Bearer $CRON_SECRET" localhost:3000/api/sturdle/tick
   ```

   It answers 200 with what the tick did, for instance when nothing was left to do:

   ```json
   {
     "skipped": false,
     "jobs": { "completed": 0, "failed": 0, "suspended": 0 },
     "cronsFired": 0,
     "delayedPromoted": 0,
     "staleReleased": 0,
     "budgetExhausted": false,
     "hasMore": false
   }
   ```

   Without the right secret it answers 401. If part of the tick failed (the database is
   unreachable, say) it answers 500; the other responses are listed in
   [`@sturdle/serverless`](../../packages/serverless/README.md). With `CRON_SECRET` unset or with
   whitespace around it, or in `standalone` mode, the route answers 500.

### Noticing a schedule that never arrives

When work has been overdue for more than 5 minutes (`lagWarningMs`), the example logs
`[sturdle] lag on queue "default": work overdue for … s`. In `on-demand` the engine looks at the
start of every tick and after an enqueue (there at most once every 5 minutes per instance), so
with a wrong secret or no schedule it is the app's own enqueues that report it.

With a call every 15 minutes (the Hobby setting below) and that default, the example will also log
the warning when nothing is wrong: for work that is only waiting for the next call, a sleep or a
retry that came due more than 5 minutes before it, say. Raise the threshold above the interval:
pass, for instance, `lagWarningMs: 20 * 60_000` to `new Engine({ … })` in `lib/engine.ts`.

### Precision: as good as the schedule is frequent

In `on-demand` mode time passes for the engine only while it ticks. A cron, a delayed job, a
`step.sleep`, a retry backoff and the recovery of a job whose process died all wait for the first
tick after they are due. Ticks come from the schedule and from enqueues, so in an app that is not
enqueuing anything they are as precise as the schedule is frequent: with a call every 15 minutes,
a retry due in a few seconds can wait 15 minutes or more. A cron occurrence found more than
`cronMaxLatenessMs` late (default 1 hour) is not fired, so call the route more often than that.

A tick stops claiming jobs as its budget runs out (50 seconds by default on the tick route, 10
after an enqueue) and reports `hasMore` if work is left, which waits for the next tick. Nothing
interrupts running code: once the budget is spent, a job that has completed a step is suspended
before its next one, and the tick waits for whatever is still running, under the `maxDuration` of
its route (60 seconds on both routes here). So keep a step, or a handler without steps, short
compared with what `maxDuration` leaves after the budget (10 seconds on the tick route), or lower
the budget.

## Deploying `on-demand` on Vercel

In your own app: set `DATABASE_URL`, `STURDLE_MODE=on-demand` and `CRON_SECRET` as environment
variables, and keep `vercel.json` at the root of the project.

`vercel.json` asks for a call every minute (`* * * * *`). **The Hobby plan's documented minimum
interval is 15 minutes: use `*/15 * * * *` there.** What a Hobby deployment does with a per-minute
schedule was not verified.

No deployment was made, so the behaviour of the after-response hook (`after()`) on the platform was
not exercised: it has only run under `next dev` and `next start` on a local machine.

Each running instance holds its own `pg` pool. This example leaves it at its defaults; on a
serverless platform, consider passing the adapter a `pool` with a small `max`, registered with the
platform's idle-connection helper
([`attachDatabasePool`](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package)
in `@vercel/functions`).

### Platform facts

Read in the documentation on **2026-11-25**. This example has been built and run locally only: it
has not been deployed to Vercel. Limits differ by plan and change over time, so check the linked
pages.

- **Declaring the schedule.** The `schedules` object of `vercel.json`, keyed by schedule name, each
  with a cron expression (`schedule`, UTC unless `timezone` is set) and here a `path`. A path
  schedule sends `POST` unless `requestMethod` says `GET`; the route accepts both. Schedules are in
  Beta on all plans and replace Cron Jobs (the `crons` property), which are documented as legacy.
  A static schedule starts active in production and inactive on Preview branches.
  ([Schedules](https://vercel.com/docs/schedules),
  [configuration](https://vercel.com/docs/schedules/configuration),
  [concepts](https://vercel.com/docs/schedules/concepts),
  [Cron Jobs](https://vercel.com/docs/schedules/cron-jobs))
- **Secret.** When the `CRON_SECRET` environment variable is set, path schedules send it as
  `Authorization: Bearer <CRON_SECRET>`. The documentation asks for a random string of at least 16
  characters; after changing it, redeploy.
  ([Handling scheduled runs](https://vercel.com/docs/schedules/handle-runs))
- **Frequency.** Pro and Enterprise: at most every minute, each run starting within a jitter window
  that is 1 minute unless set otherwise (up to 15). Hobby: at most every 15 minutes, with a jitter
  window that is always 15 minutes, and a team limit of 5,000 schedule runs per billing period.
  ([Limits](https://vercel.com/docs/schedules/limits))
- **Failed runs.** A run of a path schedule that errors or times out is not retried; here the work
  waits for the next one. ([Concepts](https://vercel.com/docs/schedules/concepts))
- **Duration.** With fluid compute, Node.js functions default to 300 seconds; the maximum is 300
  seconds on Hobby and 800 on Pro and Enterprise (1800 in beta). A route sets its own with
  `export const maxDuration`.
  ([Limits](https://vercel.com/docs/functions/limitations#max-duration),
  [configuring it](https://vercel.com/docs/functions/configuring-functions/duration))
- **Work after the response.** `after` from `next/server`, stable since Next.js 15.1 (checked
  against the 16.3.6 installed here). Its callback runs once the response is finished, within the
  route's maximum duration.
  ([`after`](https://nextjs.org/docs/app/api-reference/functions/after))

## Why the worker lives in `instrumentation.ts`

In `standalone` mode. Next.js calls `register()` once per server process, on the Node runtime,
before it serves a request. That is exactly one worker per process, started before the first
`POST /api/enqueue` can arrive, with no second process to deploy. The guard in `lib/engine.ts`
(`globalThis`) keeps a single engine when Next.js re-evaluates modules in development.

The trade-off: the worker shares the process, the event loop and the connection pool with your
HTTP handlers. For heavier jobs, run the same `getEngine()` from a separate Node entry point
(`node --import ./worker.js`) and drop `instrumentation.ts`; nothing else changes.

## Adapting it

- Copy `jobs/`, `lib/engine.ts` and `instrumentation.ts` into your app, and install the
  packages from npm: `npm i @sturdle/engine @sturdle/postgres pg`.
- For `on-demand`, also install `@sturdle/serverless`, copy `app/api/sturdle/tick/route.ts` and
  `vercel.json` (or point your own scheduler at the route), and call `after()` as
  `app/api/enqueue/route.ts` does.
- Keep `serverExternalPackages` in `next.config.ts`: the adapter reads its SQL migrations from
  disk and holds a `pg` pool, neither of which belongs in a bundle.
