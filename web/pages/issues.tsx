import { useEffect, useRef, useState, type CSSProperties, type ReactElement } from "react";
import type { Axis, IssueRow } from "../../src/store/issues.ts";
import { call, useLive, useQuery } from "../api.ts";
import { ago, count, number, short } from "../format.ts";
import { useKeys } from "../keys.ts";
import { assignItems, resolveItems, setStatus, type Member } from "../parts/actions.ts";
import { Confirm } from "../parts/dialog.tsx";
import { Menu } from "../parts/menu.tsx";
import { describeTrace, Reading, TimeAxis, Trace, useNarrow, usePointer } from "../parts/trace.tsx";
import { go, Link, useLocation, withQuery } from "../router.ts";
import type { Shell } from "../shell.tsx";

interface List {
  issues: IssueRow[];
  total: number;
  axis: Axis;
  latestRelease: string | null;
}

const DEFAULT_SEARCH = "is:open";
const STATUS = [["Open", "is:open"], ["Resolved", "is:resolved"], ["Ignored", "is:ignored"], ["All", ""]] as const;
const RANGES = [["24h", "24 hours"], ["7d", "7 days"], ["30d", "30 days"]] as const;
const SORTS = [["recent", "Last seen"], ["new", "First seen"], ["events", "Most events"], ["users", "Most people"]] as const;
const PAGE = 50;

export function IssuesPage({ project, shell }: { project: string; shell: Shell }): ReactElement {
  const { query } = useLocation();
  const search = query.get("search") ?? DEFAULT_SEARCH;
  const range = query.get("range") ?? "7d";
  const sort = query.get("sort") ?? "recent";
  const page = Number(query.get("page")) || 0;
  const path = `/projects/${project}/issues?${new URLSearchParams({ search, range, sort, page: String(page) }).toString()}`;
  const { data, error, waiting, fresh, reload } = useQuery<List>(path);
  const details = useQuery<{ members: Member[]; keys: { dsn: string }[] }>(`/projects/${project}`);
  useLive(project, () => void reload());

  const [shown, held] = useCalmList(path, data, fresh);
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const [cursor, setCursor] = useState(-1);
  const [deleting, setDeleting] = useState(false);
  const [assigning, setAssigning] = useState(false);
  const searchBox = useRef<HTMLInputElement>(null);
  const rows = useRef<HTMLOListElement>(null);
  const { pointer, follow } = usePointer(shown?.axis);

  useEffect(() => {
    setSelected(new Set());
    setCursor(-1);
  }, [path]);
  useEffect(() => {
    document.title = `${shell.projectName(project)} – Faultline`;
  }, [project, shell]);

  const issues = shown?.issues ?? [];
  const marked = issues.filter((issue) => selected.has(issue.id));
  const chosen = marked.map((issue) => issue.id);
  // Without a selection, keys act on the issue under the cursor.
  const targets = chosen.length > 0 ? chosen : issues[cursor] ? [issues[cursor].id] : [];
  const failed = (problem: Error): void => shell.say(problem.message);
  const done = (text: string) => (): void => {
    shell.say(text);
    setSelected(new Set());
    held.accept();
    void reload();
  };
  const latest = shown?.latestRelease ?? null;
  const act = {
    resolve: () => resolveItems(targets, latest, done(`${count(targets.length, "issue")} resolved`), failed),
    ignore: () => void setStatus(targets, "ignored").then(done(`${count(targets.length, "issue")} ignored`), failed),
    reopen: () => void setStatus(targets, "open").then(done(`${count(targets.length, "issue")} opened again`), failed),
    merge: () => void call("POST", "/issues/merge", { issues: chosen }).then(done(`${count(chosen.length, "issue")} merged into one`), failed),
  };
  const move = (step: number): void => {
    const next = Math.min(issues.length - 1, Math.max(0, cursor + step));
    setCursor(next);
    rows.current?.children[next]?.scrollIntoView({ block: "nearest" });
  };
  const toggle = (id: number): void => {
    const next = new Set(selected);
    if (!next.delete(id)) next.add(id);
    setSelected(next);
  };
  useKeys({
    j: () => move(1),
    k: () => move(-1),
    Enter: () => issues[cursor] && go(`/${project}/issues/${issues[cursor].id}?range=${range}`),
    x: () => issues[cursor] && toggle(issues[cursor].id),
    e: () => targets.length > 0 && act.resolve()[0]!.act(),
    i: () => targets.length > 0 && act.ignore(),
    a: () => targets.length > 0 && setAssigning(true),
    m: () => (chosen.length > 1 ? act.merge() : shell.say("Select two or more issues with x to merge them.")),
    ".": () => held.accept(),
    "/": () => searchBox.current?.select(),
    Escape: () => setSelected(new Set()),
  });

  const status = STATUS.find(([, value]) => (value ? search.split(/\s+/).includes(value) : !/(?:^|\s)[!-]?is:(?:open|unresolved|resolved|ignored)\b/.test(search)))?.[1];
  const setStatusFilter = (value: string): void => {
    const rest = search.split(/\s+/).filter((word) => !/^[!-]?is:(?:open|unresolved|resolved|ignored)$/.test(word));
    submit([value, ...rest].filter(Boolean).join(" "));
  };
  // An empty search has to stay in the address, or the default would come back.
  const submit = (text: string): void => go(withQuery({ search: text === DEFAULT_SEARCH ? null : text || " ", page: null }));

  return (
    <main className="issues">
      <h1 className="unseen">Issues</h1>
      <div className="filters">
        <form
          role="search"
          onSubmit={(event) => {
            event.preventDefault();
            submit(searchBox.current!.value.trim());
            searchBox.current!.blur();
          }}
        >
          <input key={search} ref={searchBox} type="search" defaultValue={search.trim()} aria-label="Search issues" aria-describedby="search-hint" placeholder="is:open release:2.4 url:basket browser:Safari*" spellCheck={false} autoCapitalize="none" autoComplete="off" />
        </form>
        <div className="choices" role="group" aria-label="Status">
          {STATUS.map(([name, value]) => (
            <button key={name} type="button" aria-pressed={status === value} onClick={() => setStatusFilter(value)}>{name}</button>
          ))}
        </div>
        <div className="choices" role="group" aria-label="Time">
          {RANGES.map(([value, name]) => (
            <button key={value} type="button" aria-pressed={range === value} title={`The last ${name}`} onClick={() => go(withQuery({ range: value === "7d" ? null : value }), { replace: true })}>{value}</button>
          ))}
        </div>
        <Menu label="Sort" items={SORTS.map(([value, text]) => ({ text, chosen: sort === value, act: () => go(withQuery({ sort: value === "recent" ? null : value, page: null })) }))}>
          {SORTS.find(([value]) => value === sort)?.[1] ?? "Sort"}
        </Menu>
      </div>
      <p id="search-hint" className="unseen">Words, and pairs such as is:open, release:2.4, url:basket or user:ann@example.com. An exclamation mark in front turns a pair around.</p>

      {error && <p className="problem" role="alert">{error.message}</p>}
      {shown && (
        <section className={waiting ? "record waiting" : "record"} aria-label="Issues">
          <div className="record-head">
            {chosen.length > 0 ? (
              <div className="selection" role="toolbar" aria-label="Selected issues">
                <strong>{chosen.length} selected</strong>
                <Menu items={act.resolve()}>Resolve</Menu>
                {marked.some((issue) => issue.status !== "ignored") && <button type="button" onClick={act.ignore}>Ignore</button>}
                {marked.some((issue) => issue.status !== "open") && <button type="button" onClick={act.reopen}>Open again</button>}
                <button type="button" onClick={act.merge} disabled={chosen.length < 2}>Merge</button>
                <Menu open={assigning} onOpenChange={setAssigning} items={assignItems(targets, details.data?.members ?? [], undefined, shell.user.id, done("Assigned"), failed)}>Assign</Menu>
                <button type="button" onClick={() => setDeleting(true)}>Delete</button>
                <button type="button" className="quiet" onClick={() => setSelected(new Set())}>Cancel</button>
              </div>
            ) : (
              <p className="total">{count(shown.total, "issue")}</p>
            )}
            <div className="record-axis"><TimeAxis axis={shown.axis} /></div>
            <span className="figure head">Events</span>
            <span className="figure head">People</span>
          </div>

          {assigning && chosen.length === 0 && targets.length > 0 && (
            <div className="floating"><Menu open onOpenChange={setAssigning} items={assignItems(targets, details.data?.members ?? [], issues[cursor]?.assignee?.id ?? null, shell.user.id, done("Assigned"), failed)}>Assign to</Menu></div>
          )}

          {held.newcomers.length > 0 && (
            <button type="button" className="newcomers" onClick={held.accept}>
              <strong>{held.newcomers.length === 1 ? "New in this list" : `${held.newcomers.length} more in this list`}</strong>
              <span>{[held.newcomers[0]!.title, held.newcomers[0]!.detail].filter(Boolean).join(": ")}</span>
              <span className="show">Show</span>
            </button>
          )}

          <ol ref={rows}>
            {issues.map((issue, index) => (
              <Row
                key={issue.id}
                issue={issue}
                axis={shown.axis}
                to={`/${project}/issues/${issue.id}${range === "7d" ? "" : `?range=${range}`}`}
                active={index === cursor}
                selected={selected.has(issue.id)}
                onSelect={() => toggle(issue.id)}
                follow={follow}
                pointer={pointer}
              />
            ))}
          </ol>
          {issues.length === 0 && <Empty search={search.trim()} project={project} dsn={details.data?.keys[0]?.dsn} />}
          {shown.total > PAGE && (
            <nav className="pages" aria-label="Pages">
              <button type="button" disabled={page === 0} onClick={() => go(withQuery({ page: page > 1 ? String(page - 1) : null }))}>Newer</button>
              <span>{number(page * PAGE + 1)} to {number(Math.min(shown.total, (page + 1) * PAGE))} of {number(shown.total)}</span>
              <button type="button" disabled={(page + 1) * PAGE >= shown.total} onClick={() => go(withQuery({ page: String(page + 1) }))}>Older</button>
            </nav>
          )}
        </section>
      )}
      {deleting && (
        <Confirm title={`Delete ${count(chosen.length, "issue")}?`} action="Delete with all events" onClose={() => setDeleting(false)} onConfirm={() => void call("POST", "/issues/delete", { issues: chosen }).then(done("Deleted"), failed)}>
          <p>This cannot be undone. If the same error happens again, it will be a new issue. To stop hearing about it, ignore it instead.</p>
        </Confirm>
      )}
    </main>
  );
}

function Row({ issue, axis, to, active, selected, onSelect, follow, pointer }: {
  issue: IssueRow;
  axis: Axis;
  to: string;
  active: boolean;
  selected: boolean;
  onSelect(): void;
  follow: ReturnType<typeof usePointer>["follow"];
  pointer: ReturnType<typeof usePointer>["pointer"];
}): ReactElement {
  const [reading, setReading] = useState(false);
  const narrow = useNarrow();
  const fresh = Date.now() - issue.firstSeen < 86_400_000;
  return (
    <li className={`row${active ? " active" : ""}${selected ? " selected" : ""}${issue.status === "open" ? "" : " settled"}`} aria-current={active || undefined}>
      <label className="pick"><input type="checkbox" checked={selected} onChange={onSelect} aria-label={`Select ${issue.title}`} /></label>
      <div className="what">
        <Link to={to} className="name">
          <strong>{issue.title}</strong>{issue.detail && <span> {issue.detail}</span>}
        </Link>
        <p className="where">
          {issue.regressed ? <b className="back">Came back</b> : fresh ? <b className="fresh">New</b> : null}
          {issue.status !== "open" && <b>{issue.status === "resolved" ? "Resolved" : "Ignored"}</b>}
          {issue.level !== "error" && <span className="level">{issue.level}</span>}
          <span className="place"><bdi dir="ltr">{issue.place}</bdi></span>
          <time dateTime={new Date(issue.lastSeen).toISOString()}>{ago(issue.lastSeen)}</time>
          {issue.assignee && <span className="assignee">{issue.assignee.name}</span>}
        </p>
      </div>
      <div
        className="record-trace"
        onPointerMove={(event) => {
          setReading(true);
          follow.onPointerMove(event);
        }}
        onPointerLeave={() => {
          setReading(false);
          follow.onPointerLeave();
        }}
      >
        <Trace values={issue.trace} axis={axis} height={narrow ? 40 : 62} label={describeTrace(issue.trace, axis)} />
        {pointer && <i className="crosshair" style={{ "--x": `${pointer.x}%` } as CSSProperties} />}
        {pointer && reading && <Reading pointer={pointer} values={issue.trace} axis={axis} />}
      </div>
      <span className="figure" title={`${number(issue.events)} events since the beginning`}>{short(issue.events)}<span className="unseen"> events</span></span>
      <span className="figure" title={`${number(issue.users)} people`}>{issue.users > 0 ? short(issue.users) : "–"}<span className="unseen"> people</span></span>
    </li>
  );
}

/**
 * New events arrive all the time, and a list that jumps under the pointer is hard to use. So numbers change in place, and
 * issues that are new to the list wait behind a line at the top until someone wants to see them.
 */
function useCalmList(path: string, data: List | undefined, fresh: boolean): [List | undefined, { newcomers: IssueRow[]; accept(): void }] {
  const [base, setBase] = useState<{ path: string; order: number[] }>();
  const latest = useRef<List>(undefined);
  latest.current = fresh ? data : undefined;
  useEffect(() => {
    // Until the answer is there, the data is from the page before or from the last visit.
    if (data && fresh) setBase((before) => (before?.path === path ? before : { path, order: data.issues.map((issue) => issue.id) }));
  }, [path, data, fresh]);

  const accept = (): void => {
    if (latest.current) setBase(undefined);
  };
  useEffect(() => {
    if (!base && latest.current) setBase({ path, order: latest.current.issues.map((issue) => issue.id) });
  }, [base, path]);

  if (!data || base?.path !== path || base.order.length === 0) return [data, { newcomers: [], accept }];
  const byId = new Map(data.issues.map((issue) => [issue.id, issue]));
  const issues = base.order.flatMap((id) => byId.get(id) ?? []);
  return [{ ...data, issues }, { newcomers: data.issues.filter((issue) => !base.order.includes(issue.id)), accept }];
}

function Empty({ search, project, dsn }: { search: string; project: string; dsn: string | undefined }): ReactElement {
  if (search && search !== DEFAULT_SEARCH) {
    return <div className="empty"><p>No issue matches <code>{search}</code>.</p><p><Link to={`/${project}?search=+`}>Show all issues</Link></p></div>;
  }
  return (
    <div className="empty">
      <p>No open issues. To send the first event, put this DSN into the Sentry SDK of your app:</p>
      {dsn && <p><code>{dsn}</code></p>}
      <p><Link to={`/${project}/settings`}>How to connect an app</Link></p>
    </div>
  );
}
