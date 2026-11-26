import cronParser from "cron-parser";

const TZ_PREFIX_PATTERN = /^TZ=(\S+)\s+(.+)$/;

/**
 * Splits a cron expression into its schedule and timezone, supporting the `TZ=<zone> <cron>`
 * prefix (e.g. "TZ=Europe/Rome 30 9 * * THU"). Without the prefix the timezone defaults to UTC.
 */
export const parseCronExpression = (cron: string): { expression: string; tz: string } => {
  const match = TZ_PREFIX_PATTERN.exec(cron.trim());
  if (match) {
    const [, tz, expression] = match;
    return { expression: (expression ?? "").trim(), tz: (tz ?? "").trim() };
  }

  return { expression: cron.trim(), tz: "UTC" };
};

export const getNextCronRun = (cron: string, currentDate: Date = new Date()) => {
  const { expression, tz } = parseCronExpression(cron);
  const interval = cronParser.parseExpression(expression, {
    currentDate,
    tz,
  });
  return interval.next().toDate();
};

/** The latest occurrence of `cron` at or before `at`. */
export const getPreviousCronRun = (cron: string, at: Date = new Date()) => {
  const { expression, tz } = parseCronExpression(cron);
  // Occurrences fall on whole seconds and `prev` is strictly "before": ask from the start of the
  // second that follows the one `at` is in.
  const currentDate = new Date((Math.floor(at.getTime() / 1000) + 1) * 1000);
  let latest = cronParser.parseExpression(expression, { currentDate, tz }).prev().toDate();

  // `prev` skips an occurrence that a spring-forward gap moves to a later time, `next` reports it:
  // walk forward so that both agree on what the occurrences are.
  let following = getNextCronRun(cron, latest);
  while (following > latest && following <= at) {
    latest = following;
    following = getNextCronRun(cron, latest);
  }

  return latest;
};
