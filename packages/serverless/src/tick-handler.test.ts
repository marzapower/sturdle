import { type Engine, TickError, type TickResult } from "@sturdle/engine";
import { describe, expect, expectTypeOf, it, vi } from "vitest";

import { createTickHandler, type TickHandlerOptions } from "./tick-handler.js";

const SECRET = "test-secret";

const RESULT: TickResult = {
  skipped: false,
  jobs: { completed: 2, failed: 1, suspended: 0 },
  cronsFired: 1,
  delayedPromoted: 3,
  staleReleased: 0,
  budgetExhausted: false,
  hasMore: false,
};

function fakeEngine(tick = vi.fn<Engine["tick"]>().mockResolvedValue(RESULT)) {
  return { engine: { tick } as unknown as Engine, tick };
}

function tickRequest({
  method = "POST",
  authorization = `Bearer ${SECRET}`,
}: { method?: string; authorization?: string | null } = {}) {
  return new Request("http://localhost/tick", {
    method,
    headers: authorization === null ? {} : { authorization },
  });
}

async function expectJson(response: Response, status: number, body: unknown) {
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).toBe("application/json");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toStrictEqual(body);
}

describe("createTickHandler", () => {
  it.each([
    ["an empty string", ""],
    ["undefined", undefined],
    ["a number", 42],
  ])("refuses to be created when the secret is %s", (_, secret) => {
    const { engine } = fakeEngine();

    expect(() => createTickHandler({ engine, secret: secret as string })).toThrow(
      new Error("createTickHandler: secret must be a non-empty string"),
    );
  });

  it.each([
    ["a leading space", ` ${SECRET}`],
    ["a trailing space", `${SECRET} `],
    ["a trailing newline", `${SECRET}\n`],
    ["a leading tab", `\t${SECRET}`],
    ["nothing but spaces", "   "],
  ])("refuses to be created when the secret has %s", (_, secret) => {
    const { engine } = fakeEngine();

    expect(() => createTickHandler({ engine, secret })).toThrow(
      new Error("createTickHandler: secret must not start or end with whitespace"),
    );
  });

  it.each([
    ["200", "GET", `Bearer ${SECRET}`, async () => RESULT],
    ["401", "GET", "Bearer wrong", async () => RESULT],
    ["405", "PUT", `Bearer ${SECRET}`, async () => RESULT],
    ["500", "POST", `Bearer ${SECRET}`, async () => Promise.reject(new Error("boom"))],
    [
      "500 with a partial result",
      "POST",
      `Bearer ${SECRET}`,
      async () => Promise.reject(new TickError([new Error("boom")], RESULT)),
    ],
  ])("forbids caching its %s answer", async (_, method, authorization, tick) => {
    const handler = createTickHandler({ engine: { tick }, secret: SECRET });

    const response = await handler(tickRequest({ method, authorization }));

    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("takes any engine that has the tick() of one, whatever its class", async () => {
    const structural = {
      tick: async (options?: { budgetMs?: number }) => {
        expect(options).toStrictEqual({ budgetMs: undefined });
        return Promise.resolve(RESULT);
      },
    };
    // An `Engine` has private members: another copy of the class would not be assignable to it.
    expectTypeOf<Engine>().toExtend<TickHandlerOptions["engine"]>();
    expectTypeOf(structural).toExtend<TickHandlerOptions["engine"]>();
    expectTypeOf<() => Promise<typeof structural>>().toExtend<TickHandlerOptions["engine"]>();

    for (const engine of [structural, () => structural, async () => structural]) {
      const handler = createTickHandler({ engine, secret: SECRET });

      await expectJson(await handler(tickRequest()), 200, RESULT);
    }
  });

  it("accepts a secret with whitespace inside it", async () => {
    const { engine } = fakeEngine();
    const handler = createTickHandler({ engine, secret: "two words" });

    const response = await handler(tickRequest({ authorization: "Bearer two words" }));

    expect(response.status).toBe(200);
  });

  it.each([
    ["zero", 0],
    ["negative", -1],
    ["not a number", Number.NaN],
    ["infinite", Number.POSITIVE_INFINITY],
    ["null", null],
    ["a string", "1000"],
  ])("refuses to be created when budgetMs is %s", (_, budgetMs) => {
    const { engine } = fakeEngine();

    expect(() =>
      createTickHandler({ engine, secret: SECRET, budgetMs: budgetMs as number }),
    ).toThrow(new Error("createTickHandler: budgetMs must be a finite number greater than 0"));
  });

  it.each(["PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"])(
    "answers 405 to %s without ticking",
    async (method) => {
      const { engine, tick } = fakeEngine();
      const handler = createTickHandler({ engine, secret: SECRET });

      const response = await handler(tickRequest({ method }));

      expect(response.headers.get("allow")).toBe("GET, POST");
      await expectJson(response, 405, { error: "method not allowed" });
      expect(tick).not.toHaveBeenCalled();
    },
  );

  it("does not resolve the engine for a refused method", async () => {
    const factory = vi.fn(() => fakeEngine().engine);
    const handler = createTickHandler({ engine: factory, secret: SECRET });

    const response = await handler(tickRequest({ method: "PUT" }));

    expect(response.status).toBe(405);
    expect(factory).not.toHaveBeenCalled();
  });

  it.each([
    ["is missing", null],
    ["is empty", ""],
    ["carries a wrong secret of the same length", `Bearer ${"x".repeat(SECRET.length)}`],
    ["has no scheme", SECRET],
    ["uses another scheme", `Basic ${SECRET}`],
    ["spells the scheme in lowercase", `bearer ${SECRET}`],
    ["has no token", "Bearer"],
    ["lacks the space after the scheme", `Bearer${SECRET}`],
    ["has text after the secret", `Bearer ${SECRET} extra`],
  ])("answers 401 without ticking when the Authorization header %s", async (_, authorization) => {
    const { engine, tick } = fakeEngine();
    const handler = createTickHandler({ engine, secret: SECRET });

    const response = await handler(tickRequest({ authorization }));

    await expectJson(response, 401, { error: "unauthorized" });
    expect(tick).not.toHaveBeenCalled();
  });

  it("answers 401 without ticking when the Authorization header is set twice", async () => {
    const { engine, tick } = fakeEngine();
    const handler = createTickHandler({ engine, secret: SECRET });
    const request = new Request("http://localhost/tick", {
      method: "POST",
      headers: [
        ["authorization", `Bearer ${SECRET}`],
        ["authorization", `Bearer ${SECRET}`],
      ],
    });

    const response = await handler(request);

    await expectJson(response, 401, { error: "unauthorized" });
    expect(tick).not.toHaveBeenCalled();
  });

  it.each(["GET", "POST"])("answers 200 with the tick result to %s", async (method) => {
    const { engine, tick } = fakeEngine();
    const handler = createTickHandler({ engine, secret: SECRET });

    const response = await handler(tickRequest({ method }));

    await expectJson(response, 200, RESULT);
    expect(tick).toHaveBeenCalledTimes(1);
  });

  it("answers 500 with the partial result and the error count when the tick fails", async () => {
    const error = new TickError(
      [new Error("connection to db.internal refused"), new Error("lock query failed")],
      RESULT,
    );
    const { engine } = fakeEngine(vi.fn<Engine["tick"]>().mockRejectedValue(error));
    const handler = createTickHandler({ engine, secret: SECRET });

    const response = await handler(tickRequest());

    await expectJson(response, 500, {
      error: "Tick failed with 2 errors",
      partial: RESULT,
      errors: 2,
    });
  });

  // With two copies of the engine installed, the error of one is not an instance of the other's
  // class: the shape has to be enough.
  const shape = {
    name: "TickError",
    message: "Tick failed with 1 error",
    errors: [new Error("lock query failed")],
    partial: RESULT,
  };

  it.each([
    ["an Error", Object.assign(new Error(), shape)],
    ["a plain object", { ...shape }],
  ])("recognises %s shaped like a TickError from another copy of the engine", async (_, error) => {
    expect(error).not.toBeInstanceOf(TickError);
    const { engine } = fakeEngine(vi.fn<Engine["tick"]>().mockRejectedValue(error));
    const handler = createTickHandler({ engine, secret: SECRET });

    const response = await handler(tickRequest());

    await expectJson(response, 500, {
      error: "Tick failed with 1 error",
      partial: RESULT,
      errors: 1,
    });
  });

  it.each([
    ["no partial result", { partial: undefined }],
    ["a null partial result", { partial: null }],
    ["an empty partial result", { partial: {} }],
    ["a partial result without a skipped flag", { partial: { jobs: RESULT.jobs } }],
    [
      "a partial result whose skipped flag is not a boolean",
      { partial: { ...RESULT, skipped: 0 } },
    ],
    ["a partial result without job counts", { partial: { skipped: false } }],
    ["a partial result with null job counts", { partial: { ...RESULT, jobs: null } }],
    ["a partial result whose job counts are not an object", { partial: { ...RESULT, jobs: 2 } }],
    ["errors that are not an array", { errors: 1 }],
    ["another name", { name: "Error" }],
  ])("does not take an error with %s for a TickError", async (_, override) => {
    const error = Object.assign(new Error(), shape, override);
    const { engine } = fakeEngine(vi.fn<Engine["tick"]>().mockRejectedValue(error));
    const handler = createTickHandler({ engine, secret: SECRET });

    const response = await handler(tickRequest());

    await expectJson(response, 500, { error: "Tick failed with 1 error" });
  });

  it("answers 500 with only the message when the tick throws anything else", async () => {
    const tick = vi
      .fn<Engine["tick"]>()
      .mockRejectedValue(new Error("tick() is only available in on-demand mode"));
    const { engine } = fakeEngine(tick);
    const handler = createTickHandler({ engine, secret: SECRET });

    const response = await handler(tickRequest());

    await expectJson(response, 500, { error: "tick() is only available in on-demand mode" });
  });

  it("answers 500 without echoing a thrown value that is not an Error", async () => {
    const { engine } = fakeEngine(vi.fn<Engine["tick"]>().mockRejectedValue(Object.create(null)));
    const handler = createTickHandler({ engine, secret: SECRET });

    const response = await handler(tickRequest());

    await expectJson(response, 500, { error: "unknown error" });
  });

  it("passes budgetMs to tick()", async () => {
    const { engine, tick } = fakeEngine();
    const handler = createTickHandler({ engine, secret: SECRET, budgetMs: 1234 });

    await handler(tickRequest());

    expect(tick).toHaveBeenCalledWith({ budgetMs: 1234 });
  });

  it("resolves the engine from the factory on every authenticated request", async () => {
    const { engine, tick } = fakeEngine();
    const factory = vi.fn(() => Promise.resolve(engine));
    const handler = createTickHandler({ engine: factory, secret: SECRET });

    await handler(tickRequest());
    const response = await handler(tickRequest());

    await expectJson(response, 200, RESULT);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it("does not resolve the engine before authenticating", async () => {
    const factory = vi.fn(() => fakeEngine().engine);
    const handler = createTickHandler({ engine: factory, secret: SECRET });

    const response = await handler(tickRequest({ authorization: "Bearer wrong-secret" }));

    expect(response.status).toBe(401);
    expect(factory).not.toHaveBeenCalled();
  });

  it("answers 401, not a throw, for a wrong secret of a different length", async () => {
    const { engine, tick } = fakeEngine();
    const handler = createTickHandler({ engine, secret: SECRET });

    for (const wrong of ["t", `${SECRET}${"x".repeat(1000)}`]) {
      const response = await handler(tickRequest({ authorization: `Bearer ${wrong}` }));

      await expectJson(response, 401, { error: "unauthorized" });
    }
    expect(tick).not.toHaveBeenCalled();
  });

  it("answers 500 with a JSON body when the engine factory rejects", async () => {
    const handler = createTickHandler({
      engine: () => Promise.reject(new Error("DATABASE_URL is not set")),
      secret: SECRET,
    });

    const response = await handler(tickRequest());

    await expectJson(response, 500, { error: "DATABASE_URL is not set" });
  });

  it("answers 500 with a JSON body when the engine factory throws", async () => {
    const handler = createTickHandler({
      engine: () => {
        throw new Error("no engine");
      },
      secret: SECRET,
    });

    const response = await handler(tickRequest());

    await expectJson(response, 500, { error: "no engine" });
  });
});
