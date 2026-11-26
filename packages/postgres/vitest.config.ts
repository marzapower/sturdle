import { defineConfig } from "vitest/config";

export default defineConfig({
  // Tests import the engine from its TypeScript sources, like the `sturdle-source` export
  // condition the tsconfigs use, so they never depend on a prior `pnpm build`. It has to be set
  // under `ssr`: tests in the node environment are resolved there, and the top-level
  // `resolve.conditions` only applies to the client environment.
  ssr: {
    resolve: {
      conditions: ["sturdle-source"],
    },
  },
  test: {
    environment: "node",
  },
});
