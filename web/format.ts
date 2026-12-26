const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const number = (value: number): string => value.toLocaleString("en");

/** "248", "12.9k", "1.2M" */
export function short(value: number): string {
  if (value < 10_000) return number(value);
  return value < 1_000_000 ? `${(value / 1000).toFixed(value < 100_000 ? 1 : 0)}k` : `${(value / 1_000_000).toFixed(1)}M`;
}

export const count = (value: number, one: string, many = `${one}s`): string => `${number(value)} ${value === 1 ? one : many}`;

export function ago(time: number, now = Date.now()): string {
  const past = now - time;
  if (past < 45_000) return "just now";
  if (past < HOUR) return `${Math.max(1, Math.round(past / MINUTE))} min ago`;
  if (past < 36 * HOUR) return `${Math.round(past / HOUR)} h ago`;
  if (past < 60 * DAY) return `${Math.round(past / DAY)} days ago`;
  return day(time);
}

const dayFormat = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" });
const weekday = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short" });
const weekdayOnly = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric" });
const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
const seconds = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

export const day = (time: number): string => dayFormat.format(time);
export const shortDay = (time: number): string => weekday.format(time);
export const dayOfWeek = (time: number): string => weekdayOnly.format(time);
export const hour = (time: number): string => clock.format(time);
export const moment = (time: number): string => `${dayFormat.format(time)}, ${seconds.format(time)}`;

/** "tea-shop@2.4.0" is "2.4.0" where the program is clear. */
export const version = (release: string): string => {
  const name = release.slice(release.lastIndexOf("@") + 1);
  return /^[0-9a-f]{12,}$/.test(name) ? name.slice(0, 10) : name;
};
