export const HOUR = 3_600_000;
const HISTORY = 24 * 7;
const ENOUGH_HISTORY = 24;

export interface Spike {
  count: number;
  /** Events in a usual hour. */
  usual: number;
  limit: number;
}

/**
 * Whether the current hour is unusual for an issue.
 *
 * "Usual" is the mean per hour over the last seven days, or over the last day if that is more. If errors come at random
 * and independently, their number in an hour strays from the mean by about its square root. So the limit is five times
 * that above the usual, and at least three times the usual and 20 events: errors do not come independently, and nobody
 * wants a message about the fourth event of something that normally happens once.
 *
 * An issue that is younger than a day has no usual hour yet. It was announced as new.
 */
export function findSpike(byHour: ReadonlyMap<number, number>, hour: number, firstHour: number): Spike | undefined {
  const count = byHour.get(hour) ?? 0;
  const history = Math.min(hour - firstHour, HISTORY);
  if (history < ENOUGH_HISTORY) return undefined;
  const mean = (hours: number): number => {
    let sum = 0;
    for (let back = 1; back <= hours; back++) sum += byHour.get(hour - back) ?? 0;
    return sum / hours;
  };
  const usual = Math.max(mean(history), mean(ENOUGH_HISTORY));
  const limit = Math.ceil(Math.max(20, usual * 3, usual + 5 * Math.sqrt(usual)));
  return count >= limit ? { count, usual: Math.round(usual * 10) / 10, limit } : undefined;
}

export function explainSpike({ count, usual, limit }: Spike): string {
  return `${count} events in this hour. Usual is ${usual} an hour, and ${limit} counts as a spike.`;
}
