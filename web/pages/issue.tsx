import { useEffect, useState, type CSSProperties, type ReactElement } from "react";
import type { Breadcrumb } from "../../src/protocol/event.ts";
import type { EventDetails, EventRow, IssueDetails } from "../../src/store/issues.ts";
import { call, useLive, useQuery } from "../api.ts";
import { ago, count, day, moment, number, version } from "../format.ts";
import { useKeys } from "../keys.ts";
import { assignItems, resolveItems, setStatus, type Member } from "../parts/actions.ts";
import { Confirm } from "../parts/dialog.tsx";
import { GroupingPanel } from "../parts/grouping.tsx";
import { Menu } from "../parts/menu.tsx";
import { Exceptions } from "../parts/stack.tsx";
import { describeTrace, Reading, slotName, TimeAxis, Trace, usePointer } from "../parts/trace.tsx";
import { Fields, Value } from "../parts/value.tsx";
import { go, Link, useLocation, withQuery } from "../router.ts";
import type { Shell } from "../shell.tsx";

type Details = IssueDetails & { members: Member[]; projectName: string };

const TABS = [["event", "Event"], ["events", "All events"], ["grouping", "Grouping"], ["history", "History"]] as const;

export function IssuePage({ project, id, shell }: { project: string; id: string; shell: Shell }): ReactElement {
  const { query } = useLocation();
  const tab = TABS.find(([key]) => key === query.get("tab"))?.[0] ?? "event";
  const range = query.get("range") ?? "7d";
  const which = query.get("event") ?? "latest";
  const issue = useQuery<Details>(`/issues/${id}?range=${range}`);
  const event = useQuery<EventDetails>(`/issues/${id}/events/${which}`);
  const [deleting, setDeleting] = useState(false);
  const [assigning, setAssigning] = useState(false);
  // The event in view stays the same. Only the numbers around it follow.
  useLive(project, () => void issue.reload());

  const back = `/${project}`;
  const data = issue.data;
  useEffect(() => {
    if (data) document.title = `${data.title} – ${data.projectName}`;
  }, [data]);

  const failed = (error: Error): void => shell.say(error.message);
  const done = (text: string) => (): void => {
    shell.say(text);
    void issue.reload();
    void event.reload();
  };
  const show = (target: number | null | undefined): void => {
    if (target) go(withQuery({ event: String(target), tab: null }), { replace: true });
  };
  const ids = [Number(id)];
  const items = data ? resolveItems(ids, data.latestRelease, done("Resolved"), failed) : [];
  const ignore = (): void => void setStatus(ids, "ignored").then(done("Ignored"), failed);
  const reopen = (): void => void setStatus(ids, "open").then(done("Opened again"), failed);
  useKeys({
    e: () => (data?.status === "open" ? items[0]?.act() : reopen()),
    i: () => (data?.status === "ignored" ? reopen() : ignore()),
    a: () => setAssigning(true),
    n: () => show(event.data?.newer),
    p: () => show(event.data?.older),
    u: () => go(back),
  });

  if (issue.error && !data) {
    return <main className="issue"><p className="problem" role="alert">{issue.error.message}</p><p><Link to={back}>Back to the issues</Link></p></main>;
  }
  if (!data || String(data.id) !== id) return <main className="issue" aria-busy="true" />;

  return (
    <main className="issue">
      <header className="issue-head">
        <div className="issue-title">
          <h1>{data.title}</h1>
          {data.detail && <p className="detail">{data.detail}</p>}
          <p className="place">{data.place}</p>
        </div>
        <div className="buttons">
          {data.status === "open" ? <Menu className="primary" items={items}>Resolve</Menu> : <button type="button" className="primary" onClick={reopen}>Open again</button>}
          {data.status === "open" && <button type="button" onClick={ignore}>Ignore</button>}
          <Menu open={assigning} onOpenChange={setAssigning} items={assignItems(ids, data.members, data.assignee?.id ?? null, shell.user.id, done("Assigned"), failed)}>{data.assignee?.name ?? "Assign"}</Menu>
          <button type="button" onClick={() => setDeleting(true)}>Delete</button>
        </div>
      </header>

      <Summary issue={data} />
      <Record issue={data} range={range} />

      <nav className="tabs" aria-label="Parts of this issue">
        {TABS.map(([key, name]) => (
          <Link key={key} to={withQuery({ tab: key === "event" ? null : key })} aria-current={tab === key ? "page" : undefined}>{name}</Link>
        ))}
      </nav>

      {tab === "event" && (event.data ? <EventView issue={data} details={event.data} show={show} /> : event.error ? <p className="nothing">{event.error.message}</p> : null)}
      {tab === "events" && <EventList issue={data} />}
      {tab === "grouping" && <GroupingPanel issue={data} event={event.data} failed={failed} changed={(text) => done(text)()} />}
      {tab === "history" && <History issue={data} />}

      {deleting && (
        <Confirm title="Delete this issue?" action="Delete with all events" onClose={() => setDeleting(false)} onConfirm={() => void call("POST", "/issues/delete", { issues: ids }).then(() => { shell.say("Deleted"); go(back); }, failed)}>
          <p>This cannot be undone. If the same error happens again, it will be a new issue. To stop hearing about it, ignore it instead.</p>
        </Confirm>
      )}
    </main>
  );
}

/** The state of the issue in one sentence or two, instead of a row of labels. */
function Summary({ issue }: { issue: Details }): ReactElement {
  const state =
    issue.status === "resolved"
      ? issue.resolvedAfter ? `Resolved for releases after ${version(issue.resolvedAfter)}.` : `Resolved ${ago(issue.resolvedAt ?? 0)}.`
      : issue.status === "ignored" ? "Ignored." : issue.regressed ? "Open again, after it was resolved." : "Open.";
  return (
    <p className="summary">
      <strong className={issue.status === "open" ? (issue.regressed ? "back" : "") : "settled"}>{state}</strong>{" "}
      {count(issue.events, "event")}{issue.users > 0 && <> hit {count(issue.users, "person", "people")}</>}.{" "}
      First seen {ago(issue.firstSeen)}{issue.firstRelease && <> in <span title={issue.firstRelease}>{version(issue.firstRelease)}</span></>}, last {ago(issue.lastSeen)}
      {issue.lastRelease && <> in <span title={issue.lastRelease}>{version(issue.lastRelease)}</span></>}.
    </p>
  );
}

function Record({ issue, range }: { issue: Details; range: string }): ReactElement {
  const { pointer, follow } = usePointer(issue.axis);
  return (
    <figure className="issue-record">
      <figcaption>
        <span>Events in the last {range === "24h" ? "24 hours" : range === "30d" ? "30 days" : "7 days"}</span>
        <div className="choices" role="group" aria-label="Time">
          {["24h", "7d", "30d"].map((value) => (
            <button key={value} type="button" aria-pressed={range === value} onClick={() => go(withQuery({ range: value === "7d" ? null : value }), { replace: true })}>{value}</button>
          ))}
        </div>
      </figcaption>
      <div className="issue-trace" {...follow}>
        <Trace values={issue.trace} axis={issue.axis} height={84} label={describeTrace(issue.trace, issue.axis)} />
        {pointer && <i className="crosshair" style={{ "--x": `${pointer.x}%` } as CSSProperties} />}
        {pointer && <Reading pointer={pointer} values={issue.trace} axis={issue.axis} />}
      </div>
      <TimeAxis axis={issue.axis} />
      <details className="as-table">
        <summary>As a table</summary>
        <table>
          <thead><tr><th scope="col">Time</th><th scope="col">Events</th></tr></thead>
          <tbody>{issue.trace.map((value, slot) => value > 0 && <tr key={slot}><td>{slotName(slot, issue.axis)}</td><td>{number(value)}</td></tr>)}</tbody>
        </table>
      </details>
    </figure>
  );
}

function EventView({ issue, details, show }: { issue: Details; details: EventDetails; show(id: number | null): void }): ReactElement {
  const { event, newer, older, grouping } = details;
  const { request, user } = event;
  return (
    <div className="event">
      <div className="event-main">
        <div className="event-nav">
          <p>
            <time dateTime={new Date(event.time).toISOString()}>{moment(event.time)}</time>
            <span>{[event.release && version(event.release), event.environment, event.transaction].filter(Boolean).join(", ")}</span>
          </p>
          <div className="buttons">
            <button type="button" disabled={newer === null} onClick={() => show(newer)}>Newer</button>
            <button type="button" disabled={older === null} onClick={() => show(older)}>Older</button>
          </div>
        </div>
        {event.message && event.exceptions.every((exception) => exception.value !== event.message?.text) && <pre className="message">{event.message.text}</pre>}
        <Exceptions key={details.id} exceptions={event.exceptions} grouping={grouping} />
        {event.breadcrumbs.length > 0 && <Breadcrumbs key={`crumbs ${details.id}`} crumbs={event.breadcrumbs} end={event.time} />}
        <Fields title="Request" entries={request ? [...(request.url ? [["address", `${request.method ?? "GET"} ${request.url}`] as [string, unknown]] : []), ...(request.query ? [["query", request.query] as [string, unknown]] : []), ...(request.data !== undefined ? [["body", request.data] as [string, unknown]] : []), ...request.headers] : []} />
        <Fields title="User" entries={Object.entries(user ?? {})} />
        <Fields title="Extra data" entries={Object.entries(event.extra)} />
        <Fields title="Environment" entries={[...(event.serverName ? [["server", event.serverName] as [string, unknown]] : []), ...Object.entries(event.contexts).filter(([, value]) => Object.keys(value as object).length > 0), ["SDK", `${event.sdk.name} ${event.sdk.version}`], ["event id", event.id]]} />
        {event.shortened && <p className="nothing">This event was very large. Some of it was cut off.</p>}
      </div>
      <Tags issue={issue} />
    </div>
  );
}

function Breadcrumbs({ crumbs, end }: { crumbs: Breadcrumb[]; end: number }): ReactElement {
  const [all, setAll] = useState(false);
  const order = [...crumbs].reverse();
  const shown = all ? order : order.slice(0, 12);
  return (
    <section className="crumbs">
      <h3>What happened before</h3>
      <ol>
        {shown.map((crumb, index) => (
          <li key={index} className={crumb.level === "error" || crumb.level === "fatal" ? "bad" : undefined}>
            <span className="when" title={crumb.time ? moment(crumb.time) : undefined}>{crumb.time ? before(end - crumb.time) : ""}</span>
            <span className="category">{crumb.category}</span>
            <span className="crumb-text">
              {crumb.message}
              {crumb.data && <Value value={Object.keys(crumb.data).length === 1 ? Object.values(crumb.data)[0] : crumb.data} />}
            </span>
          </li>
        ))}
      </ol>
      {order.length > shown.length && <button type="button" className="quiet" onClick={() => setAll(true)}>Show {order.length - shown.length} earlier ones</button>}
    </section>
  );
}

/** Seconds before the crash. */
function before(time: number): string {
  const seconds = Math.max(0, time) / 1000;
  if (seconds < 0.05) return "0 s";
  if (seconds < 100) return `−${seconds.toFixed(1)} s`;
  return seconds < 7200 ? `−${Math.round(seconds / 60)} min` : `−${Math.round(seconds / 3600)} h`;
}

function Tags({ issue }: { issue: Details }): ReactElement {
  const quote = (value: string): string => (/[\s"]/.test(value) ? `"${value.replace(/["\\]/g, "\\$&")}"` : value);
  const find = (key: string, value: string): string => `/${issue.project}?search=${encodeURIComponent(`${key}:${quote(value)}`)}`;
  return (
    <aside className="tags" aria-label="Where it happens">
      <h2>Where it happens</h2>
      {issue.tags.map((tag) => (
        <section key={tag.key}>
          <h3>{tag.key}</h3>
          <ul>
            {tag.values.slice(0, 4).map(({ value, events }) => (
              <li key={value}>
                <Link to={find(tag.key, value)} title={`Find issues with ${tag.key} ${value}`}>{tag.key === "release" ? version(value) : value}</Link>
                <span className="share">{percent(events, tag.total)}</span>
                <span className="bar" aria-hidden="true"><i style={{ width: `${(events / tag.total) * 100}%` }} /></span>
              </li>
            ))}
          </ul>
        </section>
      ))}
      {issue.people.length > 0 && (
        <section>
          <h3>people</h3>
          <ul>
            {issue.people.slice(0, 6).map((person) => (
              <li key={person.who}><Link to={find("user", person.who)}>{person.who}</Link><span className="share">{number(person.events)}</span></li>
            ))}
          </ul>
          {issue.users > 6 && <p className="more">and {number(issue.users - 6)} more</p>}
        </section>
      )}
    </aside>
  );
}

const percent = (part: number, whole: number): string => {
  const share = (part / whole) * 100;
  return share < 1 ? "<1%" : `${Math.floor(share)}%`;
};

function EventList({ issue }: { issue: Details }): ReactElement {
  const [pages, setPages] = useState<EventRow[][]>([]);
  const [problem, setProblem] = useState("");
  const load = (last: number | undefined): void => {
    call<{ events: EventRow[] }>("GET", `/issues/${issue.id}/events${last ? `?before=${last}` : ""}`).then(
      ({ events }) => setPages((all) => (last ? [...all, events] : [events])),
      (error: Error) => setProblem(error.message),
    );
  };
  useEffect(() => load(undefined), [issue.id]);
  const events = pages.flat();
  return (
    <section className="event-list">
      {problem && <p className="problem">{problem}</p>}
      <div className="scroll">
        <table>
          <thead><tr><th scope="col">Time</th><th scope="col">Message</th><th scope="col">Release</th><th scope="col">Person</th><th scope="col">Where</th></tr></thead>
          <tbody>
            {events.map((event) => (
              <tr key={event.id}>
                <td><Link to={withQuery({ event: String(event.id), tab: null })}>{moment(event.time)}</Link></td>
                <td>{event.detail || "–"}</td>
                <td>{event.release ? version(event.release) : "–"}</td>
                <td>{event.user ?? "–"}</td>
                <td>{event.url ?? "–"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {pages.at(-1)?.length === 50 && <button type="button" onClick={() => load(events.at(-1)?.id)}>Load more</button>}
      {issue.stored < issue.events && <p className="nothing">{number(issue.stored)} of {number(issue.events)} events are still stored.</p>}
    </section>
  );
}

function History({ issue }: { issue: Details }): ReactElement {
  const told = (item: Details["activity"][number]): string => {
    const who = item.user ?? "Someone";
    const texts: Record<string, string> = {
      resolved: `${who} resolved it${item.detail ? `, for releases ${item.detail.replace(/\S+$/, version)}` : ""}`,
      ignored: `${who} chose to ignore it`,
      reopened: `${who} opened it again`,
      regressed: `It came back${item.detail ? ` in ${version(item.detail)}` : ""}`,
      spike: `Unusually many events. ${item.detail}`,
      assigned: `${who} gave it to ${item.detail}`,
      unassigned: `${who} took it from its assignee`,
      merged: `${who} merged another issue into it: ${item.detail}`,
      separated: `${who} made one of its groups issue ${item.detail}`,
      "separated from": `${who} separated it from issue ${item.detail}`,
      split: `${who} split one of its groups ${item.detail.replace(", ", " into ")}`,
      "split from": `${who} split it from issue ${item.detail}`,
    };
    return texts[item.kind] ?? item.kind;
  };
  return (
    <ol className="history">
      {issue.activity.map((item, index) => <li key={index}><time title={moment(item.time)}>{day(item.time)}</time> {told(item)}</li>)}
      <li><time title={moment(issue.firstSeen)}>{day(issue.firstSeen)}</time> First event{issue.firstRelease && ` in ${version(issue.firstRelease)}`}</li>
    </ol>
  );
}
