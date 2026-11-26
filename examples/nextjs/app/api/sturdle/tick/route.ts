import { createTickHandler } from "@sturdle/serverless";

import { getEngine } from "../../../../lib/engine";

export const runtime = "nodejs";

// Seconds. Above the tick's budget (the engine's default, 50 s), with room for the jobs still in
// flight to end.
export const maxDuration = 60;

let handler: ((request: Request) => Promise<Response>) | undefined;

// The handler is created on the first request: `createTickHandler` throws without a secret, and
// `next build` loads this module, where `CRON_SECRET` need not be set.
async function tick(request: Request): Promise<Response> {
  handler ??= createTickHandler({ engine: getEngine, secret: process.env.CRON_SECRET ?? "" });
  return handler(request);
}

// For "on-demand" mode: in "standalone" `engine.tick()` throws and the answer is a 500.
export { tick as GET, tick as POST };
