import { call } from "../api.ts";
import { version } from "../format.ts";
import type { MenuItem } from "./menu.tsx";

export interface Member {
  id: number;
  name: string;
}

/** The two meanings of "resolved", with the release that the first one refers to. */
export function resolveItems(issues: number[], latest: string | null, done: () => void, failed: (error: Error) => void): MenuItem[] {
  const set = (inNextRelease: boolean) => () => void call("POST", "/issues/status", { issues, status: "resolved", inNextRelease }).then(done, failed);
  return [
    ...(latest ? [{ text: "Fixed in the next release", hint: `Comes back if it happens in a release after ${version(latest)}`, act: set(true) }] : []),
    { text: "Fixed now", hint: "Comes back with the next event", act: set(false) },
  ];
}

export function setStatus(issues: number[], status: "open" | "ignored"): Promise<unknown> {
  return call("POST", "/issues/status", { issues, status });
}

export function assignItems(issues: number[], members: Member[], current: number | null | undefined, me: number, done: () => void, failed: (error: Error) => void): MenuItem[] {
  const assign = (assignee: number | null) => () => void call("POST", "/issues/assignee", { issues, assignee }).then(done, failed);
  // Most of the time, people take an issue themselves.
  const sorted = [...members].sort((a, b) => Number(b.id === me) - Number(a.id === me));
  return [
    ...sorted.map((member) => ({ text: member.id === me ? `${member.name} (me)` : member.name, chosen: member.id === current, act: assign(member.id) })),
    { text: "Nobody", chosen: current === null, act: assign(null) },
  ];
}
