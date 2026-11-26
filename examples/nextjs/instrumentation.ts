// Next.js calls `register` once when the server boots. In "standalone" mode, starting the engine
// here means every `next start` / `next dev` process polls for jobs for as long as it lives;
// nothing runs when no process is up, which is why that mode needs a long-running Node host.
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  // In "on-demand" mode nothing starts at boot: the first request that needs the engine does it.
  if (process.env.STURDLE_MODE === "on-demand") return;

  const { getEngine } = await import("./lib/engine");
  await getEngine();
}
