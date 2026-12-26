import type { ReactElement } from "react";
import type { SplitBy } from "../../src/grouping/fingerprint.ts";
import type { EventDetails, IssueDetails } from "../../src/store/issues.ts";
import { call } from "../api.ts";
import { ago, count, moment } from "../format.ts";

const METHODS: Record<string, string> = {
  stack: "They failed in the same function, and if a line there raises the error on purpose, in the same line. Its number, the callers, library code and values in the message do not count, because they change without the bug being another one.",
  message: "They have no stack trace that says where they failed, so the message decides. Numbers, ids, dates and quoted values in it do not count.",
  type: "They have neither a stack trace nor a message, so only the route decides.",
  custom: "The program itself says which events belong together, with a fingerprint.",
};

const SPLITS: [SplitBy, string, string][] = [
  ["message", "by message", "different messages"],
  ["callers", "by callers", "different ways to the crash"],
  ["transaction", "by route", "different routes"],
];

/** Why the events of an issue are together, and the tools to disagree. */
export function GroupingPanel({ issue, event, changed, failed }: { issue: IssueDetails; event: EventDetails | undefined; changed(text: string): void; failed(error: Error): void }): ReactElement {
  const own = event && issue.groups.find((group) => group.id === event.grouping.group);
  return (
    <div className="grouping">
      <section>
        <h2>Why these events are together</h2>
        <p>{METHODS[own?.method ?? issue.groups[0]?.method ?? "stack"]}</p>
        {issue.groups.length > 1 && <p>This issue has {issue.groups.length} groups, because someone merged issues. New events of each group come here as well.</p>}
      </section>

      {event && (
        <section>
          <h2>How that was decided for the event of {moment(event.event.time)}</h2>
          {event.grouping.parts.map((part, index) => {
            const exception = event.event.exceptions.find((item) => item.frames.length === part.frames?.length && (item.type === part.title || item.type.endsWith(`.${part.title}`)));
            return (
              <div key={index} className="decision">
                <h3>{part.title}</h3>
                <p>Counts: {part.used.length > 0 ? part.used.map((text, at) => <span key={at}>{at > 0 && ", "}<code>{text}</code></span>) : "only the type"}</p>
                {exception && part.frames && (
                  <table>
                    <caption className="unseen">Which calls count for the group</caption>
                    <tbody>
                      {part.frames.map((verdict, at) => ({ verdict, frame: exception.frames[at]! })).reverse().map(({ verdict, frame }, at) => (
                        <tr key={at} className={verdict === "used" ? "used" : undefined}>
                          <td><code>{frame.fn && frame.fn !== "?" ? frame.fn : "anonymous function"}</code> <span>{frame.file}</span></td>
                          <td>{verdict === "used" ? "counts" : event.grouping.reasons[verdict]}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            );
          })}
        </section>
      )}

      <section>
        <h2>{issue.groups.length === 1 ? "The group" : "The groups"}</h2>
        <ul className="groups">
          {issue.groups.map((group) => (
            <li key={group.id}>
              <p className="group-name">
                {group.parts.flatMap((part) => part.used).slice(0, 2).map((text) => <code key={text}>{text}</code>)}
                {group.id === event?.grouping.group && issue.groups.length > 1 && <b>this event</b>}
              </p>
              <p className="group-facts">{count(group.events, "event")}, last {ago(group.lastSeen)}. Fingerprint <code>{group.hash.slice(0, 12)}</code></p>
              <div className="buttons">
                {issue.groups.length > 1 && (
                  <button type="button" onClick={() => void call("POST", `/issues/${issue.id}/groups/${group.id}/separate`, {}).then(() => changed("Now an issue of its own"), failed)}>Make this an issue of its own</button>
                )}
                {SPLITS.filter(([by]) => group.split[by] > 1).map(([by, name, what]) => (
                  <button key={by} type="button" title={`The stored events have ${group.split[by]} ${what}`} onClick={() => void call("POST", `/issues/${issue.id}/groups/${group.id}/split`, { by }).then(() => changed(`Split into ${group.split[by]} issues`), failed)}>
                    Split {name} into {group.split[by]}
                  </button>
                ))}
              </div>
            </li>
          ))}
        </ul>
        <p className="hint">Splitting and merging also hold for events that are still to come. To put two issues together, select both in the list and press m.</p>
      </section>
    </div>
  );
}
