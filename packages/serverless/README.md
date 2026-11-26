# @sturdle/serverless

The HTTP entry point of [`@sturdle/engine`](https://www.npmjs.com/package/@sturdle/engine) in
`on-demand` mode, for applications that have no long-running process and are woken by a scheduled
HTTP call. It turns `engine.tick()` into a Web-standard `Request` → `Response` handler protected by
a shared secret.

It depends on `@sturdle/engine` only, and uses `node:crypto` to check the secret.

## Usage

Create the engine in `on-demand` mode (the `mode` option, or `STURDLE_MODE=on-demand`), once per
application instance:

```ts
import { Engine } from "@sturdle/engine";
import { PostgresAdapter } from "@sturdle/postgres";
// The modules that call `JobRegistry.register` must be imported too.
import "./jobs";

let engine: Engine | undefined;

export function getEngine(): Engine {
  engine ??= new Engine({
    databaseAdapter: new PostgresAdapter({ connectionString: process.env.DATABASE_URL }),
    mode: "on-demand",
  });
  return engine;
}
```

Then mount the handler on a route that receives a Web `Request` and returns a `Response`:

```ts
import { createTickHandler } from "@sturdle/serverless";
import { getEngine } from "./engine";

let handler: ((request: Request) => Promise<Response>) | undefined;

export async function handleTick(request: Request): Promise<Response> {
  handler ??= createTickHandler({ engine: getEngine, secret: process.env.TICK_SECRET ?? "" });
  return handler(request);
}
```

The handler is created on the first request because `createTickHandler` throws when the secret is
empty or has whitespace around it. Created at module top level, an unset `TICK_SECRET` would make
the module fail to load, and with it anything that loads your route modules, a build step included.

Have your platform's scheduler call that route with GET or POST. The header must be exactly
`Authorization: Bearer <secret>`: `Bearer` with a capital B, one space, then the secret. Use a long
random ASCII string as the secret. It must not start or end with whitespace, a trailing newline
included: `createTickHandler` throws if it does. There is no need to call `engine.start()`:
`tick()` does it.

## Options

```ts
// An `Engine` is one. The shape is all that is asked, so the engine of another installed copy of
// `@sturdle/engine` is accepted too.
interface TickableEngine {
  tick(options?: { budgetMs?: number }): Promise<TickResult>;
}

interface TickHandlerOptions {
  engine: TickableEngine | (() => TickableEngine | Promise<TickableEngine>);
  secret: string;
  budgetMs?: number;
}
```

- `engine`: the engine, or a function returning it (or a promise of it). The function is called on
  every authorized request and the handler keeps nothing of what it returns, so return the same
  instance each time. It is not called for a request that is refused.
- `secret`: what callers must present. `createTickHandler` throws if it is empty, not a string, or
  starts or ends with whitespace (it is not trimmed for you). The check compares SHA-256 digests
  with `crypto.timingSafeEqual`.
- `budgetMs`: passed to `engine.tick()`; without it the engine's `tickBudgetMs` applies. If given,
  it must be a finite number greater than 0, or `createTickHandler` throws. It bounds how long the
  tick keeps claiming jobs, and cannot abort a handler: jobs in flight are waited for even past it.
  Keep it below the time limit of the route, with room for the last jobs to end.

## Responses

Every response has `content-type: application/json` and `cache-control: no-store`.

| Case                                               | Status                       | Body                                                                 |
| -------------------------------------------------- | ---------------------------- | -------------------------------------------------------------------- |
| method other than GET or POST                      | 405, with `allow: GET, POST` | `{ "error": "method not allowed" }`                                  |
| missing or wrong `Authorization: Bearer <secret>`  | 401                          | `{ "error": "unauthorized" }`                                        |
| the tick resolved                                  | 200                          | the `TickResult`                                                     |
| the tick rejected with a `TickError`               | 500                          | `{ "error": <message>, "partial": <TickResult>, "errors": <count> }` |
| anything else thrown, the engine function included | 500                          | `{ "error": <message> }`                                             |

A job whose handler throws does not make the tick fail: it is counted in `jobs.failed` of a 200
response. In a `TickError` response, `partial` is what the tick did manage and `errors` is only the
number of things that failed: the errors themselves are not sent, the engine writes them to its
log. For any other failure `error` is
the message of what was thrown, passed on as it is (`"unknown error"` if it is not an `Error`),
that of a start that failed included; only a caller holding the secret receives it.

A `TickError` is recognised by its class or by its shape (the name `TickError`, a message, a
`partial` object with a boolean `skipped` and a `jobs` object, and an `errors` array), so it is
reported as one even when the application has two copies of `@sturdle/engine` installed.

## Running a job right after enqueuing it

A job enqueued between two scheduled calls waits for the next one. To run it sooner, call
`engine.tick()` in process, inside your platform's "run after the response" hook (`after()` in
Next.js and `waitUntil()` on other platforms are examples), right after `addJob()`:

```ts
const engine = getEngine();
await engine.addJob("email/send", { to: "someone@example.com" });

// `runAfterResponse` stands for your platform's hook.
runAfterResponse(async () => {
  try {
    await engine.tick({ budgetMs: 20_000 });
  } catch (error) {
    console.error(error);
  }
});
```

Set that budget below the duration limit of the route that runs it, which may differ from the tick
route's. No HTTP request to your own application is involved. Overlapping with a scheduled call is
safe: engines on different instances claim jobs through the database, and a `tick()` on an engine
that is already ticking returns `skipped: true` at once and has the running tick make one more
pass, budget permitting.
