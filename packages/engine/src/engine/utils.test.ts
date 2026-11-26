import { describe, expect, it } from "vitest";

import { getNextCronRun, getPreviousCronRun, parseCronExpression } from "./utils.js";

describe("parseCronExpression", () => {
  it("splits the TZ= prefix from the cron expression", () => {
    expect(parseCronExpression("TZ=Europe/Rome 30 9 * * THU")).toStrictEqual({
      expression: "30 9 * * THU",
      tz: "Europe/Rome",
    });
  });

  it("defaults to UTC when there is no TZ= prefix", () => {
    expect(parseCronExpression("30 9 * * THU")).toStrictEqual({
      expression: "30 9 * * THU",
      tz: "UTC",
    });
  });

  it("trims surrounding whitespace", () => {
    expect(parseCronExpression("  TZ=Europe/Rome   30 9 * * THU  ")).toStrictEqual({
      expression: "30 9 * * THU",
      tz: "Europe/Rome",
    });
  });
});

describe("getNextCronRun", () => {
  it("resolves a TZ= prefixed cron to the correct UTC instant in summer (DST)", () => {
    const next = getNextCronRun("TZ=Europe/Rome 30 9 * * *", new Date("2026-07-01T00:00:00Z"));
    expect(next.toISOString()).toBe("2026-07-01T07:30:00.000Z");
  });

  it("resolves a TZ= prefixed cron to the correct UTC instant in winter", () => {
    const next = getNextCronRun("TZ=Europe/Rome 30 9 * * *", new Date("2026-01-05T00:00:00Z"));
    expect(next.toISOString()).toBe("2026-01-05T08:30:00.000Z");
  });

  it("behaves as before (UTC) when there is no TZ= prefix", () => {
    const next = getNextCronRun("30 9 * * *", new Date("2026-07-01T00:00:00Z"));
    expect(next.toISOString()).toBe("2026-07-01T09:30:00.000Z");
  });

  it("throws for an invalid timezone", () => {
    expect(() =>
      getNextCronRun("TZ=Not/AZone 30 9 * * *", new Date("2026-07-01T00:00:00Z")),
    ).toThrow();
  });
});

describe("getPreviousCronRun", () => {
  const previous = (cron: string, at: string) => getPreviousCronRun(cron, new Date(at));

  it("returns the occurrence at the given instant", () => {
    expect(getPreviousCronRun("* * * * *", new Date("2024-01-01T00:01:00.000Z"))).toEqual(
      new Date("2024-01-01T00:01:00.000Z"),
    );
  });

  it("returns the latest occurrence before the given instant", () => {
    expect(getPreviousCronRun("* * * * *", new Date("2024-01-01T00:01:30.000Z"))).toEqual(
      new Date("2024-01-01T00:01:00.000Z"),
    );
  });

  it("returns whole-second occurrences whatever the milliseconds of the given instant", () => {
    expect(previous("* * * * *", "2024-01-01T00:00:59.999Z")).toEqual(
      new Date("2024-01-01T00:00:00.000Z"),
    );
    expect(previous("* * * * *", "2024-01-01T00:01:00.001Z")).toEqual(
      new Date("2024-01-01T00:01:00.000Z"),
    );
    expect(previous("*/2 * * * * *", "2024-01-01T00:00:02.000Z")).toEqual(
      new Date("2024-01-01T00:00:02.000Z"),
    );
    expect(previous("*/2 * * * * *", "2024-01-01T00:00:03.999Z")).toEqual(
      new Date("2024-01-01T00:00:02.000Z"),
    );
  });

  it("resolves a TZ= prefixed cron in its timezone", () => {
    expect(
      getPreviousCronRun("TZ=Europe/Rome 0 9 * * *", new Date("2024-01-01T12:00:00.000Z")),
    ).toEqual(new Date("2024-01-01T08:00:00.000Z"));
  });

  // 02:00-03:00 does not exist in Europe/Rome on 2026-03-29: getNextCronRun moves an occurrence
  // that falls in that hour one hour later, and this one must agree with it.
  it.each([
    { cron: "0 2 * * *", moved: "2026-03-29T01:00:00.000Z" },
    { cron: "30 2 * * *", moved: "2026-03-29T01:30:00.000Z" },
  ])("does not skip the $cron occurrence moved by the spring-forward gap", ({ cron, moved }) => {
    const romeCron = `TZ=Europe/Rome ${cron}`;
    const dayBefore = getPreviousCronRun(romeCron, new Date("2026-03-28T12:00:00.000Z"));
    expect(getNextCronRun(romeCron, dayBefore).toISOString()).toBe(moved);

    expect(previous(romeCron, moved).toISOString()).toBe(moved);
    expect(previous(romeCron, "2026-03-29T12:00:00.000Z").toISOString()).toBe(moved);
    expect(previous(romeCron, new Date(Date.parse(moved) - 1000).toISOString())).toEqual(dayBefore);
  });
});
