import { after, NextResponse } from "next/server";

import { getEngine } from "../../../lib/engine";

export const runtime = "nodejs";

// Seconds. Above the budget of the tick run after the response, and the same as the tick route's:
// that tick can claim any job that is due, and waits for it to end.
export const maxDuration = 60;

const TICK_BUDGET_MS = 10_000;

// POST /api/enqueue { "to": "someone@example.com", "subject": "Hello" }
export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as Partial<{
    to: string;
    subject: string;
  }>;

  const to = body.to ?? "someone@example.com";
  const subject = body.subject ?? "Hello from Sturdle";

  const engine = await getEngine();
  const jobId = await engine.addJob("email/send", { to, subject });

  if (engine.mode === "on-demand") {
    // Runs once the response is sent, so the job need not wait for the next scheduled tick.
    after(async () => {
      try {
        await engine.tick({ budgetMs: TICK_BUDGET_MS });
      } catch (error) {
        // The job is stored: a later tick picks up whatever this one could not do.
        console.error("[sturdle] tick after enqueue failed", error);
      }
    });
  }

  return NextResponse.json({ jobId, to, subject });
}
