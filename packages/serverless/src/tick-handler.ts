import { createHash, timingSafeEqual } from "node:crypto";

import { TickError, type TickResult } from "@sturdle/engine";

/**
 * What the handler needs of an engine, which `Engine` has. Described by its shape: the `Engine` of
 * one installed copy of `@sturdle/engine` is not the type of another's.
 */
interface TickableEngine {
  tick(options?: { budgetMs?: number }): Promise<TickResult>;
}

export interface TickHandlerOptions {
  /** The "on-demand" engine to tick, or a function returning it, called on each authorized request. */
  engine: TickableEngine | (() => TickableEngine | Promise<TickableEngine>);
  /**
   * What a caller must send as `Authorization: Bearer <secret>`. Cannot be empty, nor start or end
   * with whitespace.
   */
  secret: string;
  /** Passed to `engine.tick()`. Without it the engine's `tickBudgetMs` applies. */
  budgetMs?: number;
}

const BEARER = "Bearer ";

const sha256 = (value: string) => createHash("sha256").update(value).digest();

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    // An answer is about one request at one moment: nothing in between may keep it.
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

/**
 * Recognised by shape too: with two copies of `@sturdle/engine` installed, the error of one is not
 * an instance of the class of the other.
 */
function isTickError(error: unknown): error is TickError {
  if (error instanceof TickError) {
    return true;
  }
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const { name, message, partial, errors } = error as Partial<TickError>;
  return (
    name === "TickError" &&
    typeof message === "string" &&
    isTickResult(partial) &&
    Array.isArray(errors)
  );
}

/** Enough of the shape of a `TickResult` to send it as the partial one. */
function isTickResult(value: unknown): value is TickResult {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const { skipped, jobs } = value as Partial<TickResult>;
  return typeof skipped === "boolean" && typeof jobs === "object" && jobs !== null;
}

/**
 * Returns a handler that runs one `engine.tick()` for a GET or POST request carrying the secret,
 * and answers with the outcome as JSON. The handler resolves whatever the engine does.
 */
export function createTickHandler({
  engine,
  secret,
  budgetMs,
}: TickHandlerOptions): (request: Request) => Promise<Response> {
  if (typeof secret !== "string" || secret === "") {
    throw new Error("createTickHandler: secret must be a non-empty string");
  }
  // HTTP strips whitespace from the end of a header value: such a secret could never be presented.
  if (secret !== secret.trim()) {
    throw new Error("createTickHandler: secret must not start or end with whitespace");
  }
  if (budgetMs !== undefined && !(Number.isFinite(budgetMs) && budgetMs > 0)) {
    throw new Error("createTickHandler: budgetMs must be a finite number greater than 0");
  }
  const expected = sha256(secret);

  // Digests are compared: `timingSafeEqual` takes equal lengths only, and the secret's own
  // length stays out of the comparison.
  const authorized = (header: string | null) =>
    header !== null &&
    header.startsWith(BEARER) &&
    timingSafeEqual(sha256(header.slice(BEARER.length)), expected);

  return async (request) => {
    if (request.method !== "GET" && request.method !== "POST") {
      return json(405, { error: "method not allowed" }, { allow: "GET, POST" });
    }
    if (!authorized(request.headers.get("authorization"))) {
      return json(401, { error: "unauthorized" });
    }

    try {
      const resolved = typeof engine === "function" ? await engine() : engine;
      return json(200, await resolved.tick({ budgetMs }));
    } catch (error) {
      if (isTickError(error)) {
        // The errors themselves may carry internals: only their number is sent.
        const { message, partial, errors } = error;
        return json(500, { error: message, partial, errors: errors.length });
      }
      return json(500, { error: error instanceof Error ? error.message : "unknown error" });
    }
  };
}
