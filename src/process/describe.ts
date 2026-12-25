import type { Event } from "../protocol/event.ts";
import { mainException } from "../protocol/event.ts";
import { isObject } from "../protocol/envelope.ts";
import { cleanFunction } from "../grouping/frames.ts";

const firstLine = (text: string): string => (text.split("\n").find((line) => line.trim() !== "") ?? "").trim();
const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** What the issue list says about an event. */
export function describe(event: Event): { title: string; detail: string; place: string } {
  const exception = mainException(event);
  const frame = exception?.frames.findLast((item) => item.inApp) ?? exception?.frames.at(-1);
  const place = frame ? [cleanFunction(frame.fn), frame.file].filter(Boolean).join(" in ") : (event.transaction ?? event.logger ?? "");
  if (exception?.type) return { title: cut(exception.type, 200), detail: cut(firstLine(exception.value), 500), place: cut(place, 300) };
  const text = firstLine(event.message?.text ?? "") || firstLine(exception?.value ?? "");
  return { title: cut(text || "Event without a message", 300), detail: "", place: cut(place, 300) };
}

/** Under what an event can be found and counted. */
export function tagsOf(event: Event): Record<string, string> {
  const agent = event.request?.headers.find(([name]) => name.toLowerCase() === "user-agent")?.[1];
  const context = (name: string): string => {
    const value = event.contexts[name];
    if (!isObject(value) || typeof value.name !== "string") return "";
    // "3.12.4" is one of very many. The first two numbers are what people ask for.
    const version = typeof value.version === "string" ? (/\d+(?:\.\d+)?/.exec(value.version)?.[0] ?? "") : "";
    return `${value.name} ${version}`.trim();
  };
  const exception = mainException(event);
  const tags: Record<string, string | undefined> = {
    ...event.tags,
    level: event.level,
    release: event.release,
    environment: event.environment,
    transaction: event.transaction,
    url: event.request?.url,
    server: event.serverName,
    logger: event.logger,
    browser: context("browser") || readBrowser(agent),
    os: context("os") || readSystem(agent),
    runtime: context("runtime"),
    handled: exception?.handled === undefined ? undefined : exception.handled ? "yes" : "no",
  };
  return Object.fromEntries(Object.entries(tags).filter((entry): entry is [string, string] => Boolean(entry[1])).map(([key, value]) => [key, cut(value, 300)]));
}

export function userOf(event: Event): string | undefined {
  return event.user?.email ?? event.user?.username ?? event.user?.id ?? event.user?.ip;
}

/** Name and major version, for the browsers that most people use. */
export function readBrowser(agent: string | undefined): string | undefined {
  if (!agent) return undefined;
  const found =
    /\b(Edg|OPR|SamsungBrowser|Firefox|FxiOS|CriOS)(?:A|iOS)?\/(\d+)/.exec(agent) ??
    /\b(Chrome)\/(\d+)/.exec(agent) ??
    (agent.includes("Safari/") ? /\b(Version)\/(\d+)/.exec(agent) : null);
  if (!found) return undefined;
  const names: Record<string, string> = { Edg: "Edge", OPR: "Opera", SamsungBrowser: "Samsung Internet", FxiOS: "Firefox", CriOS: "Chrome", Version: "Safari" };
  return `${names[found[1]!] ?? found[1]!} ${found[2]!}`;
}

export function readSystem(agent: string | undefined): string | undefined {
  if (!agent) return undefined;
  if (/iPhone|iPad/.test(agent)) return "iOS";
  if (agent.includes("Android")) return "Android";
  if (agent.includes("Windows")) return "Windows";
  if (agent.includes("Mac OS X")) return "macOS";
  if (agent.includes("CrOS")) return "ChromeOS";
  return agent.includes("Linux") ? "Linux" : undefined;
}
