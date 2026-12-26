import { useState, type ReactElement } from "react";
import type { Exception, Frame } from "../../src/protocol/event.ts";
import type { EventDetails } from "../../src/store/issues.ts";
import { count } from "../format.ts";
import { Value } from "./value.tsx";

type Grouping = EventDetails["grouping"];

/** The exceptions of an event, the one that was reported first, and each stack with the crash on top. */
export function Exceptions({ exceptions, grouping }: { exceptions: Exception[]; grouping: Grouping }): ReactElement {
  const order = [...exceptions].reverse();
  return (
    <>
      {order.map((exception, index) => (
        <section key={index} className="exception">
          {index > 0 && <p className="because">{exceptions.at(-1)?.isGroup ? "One of its reasons" : "Caused by"}</p>}
          {(index > 0 || order.length > 1) && (
            <h3>{exception.type || "Error"}{exception.value && <span>: {exception.value}</span>}</h3>
          )}
          {exception.frames.length > 0 ? <Stack frames={exception.frames} open={index === 0} /> : <p className="nothing">The SDK sent no stack trace for this error.</p>}
        </section>
      ))}
      {exceptions.some((exception) => exception.frames.some(looksMinified)) && grouping.method !== "custom" && (
        <p className="notice">Some of this code is minified. With its source map, this page shows the original code. The project settings explain the upload.</p>
      )}
    </>
  );
}

const looksMinified = (frame: Frame): boolean => frame.inApp && !frame.built && (frame.column ?? 0) > 250;

function Stack({ frames, open }: { frames: Frame[]; open: boolean }): ReactElement {
  const [all, setAll] = useState(false);
  const order = [...frames].reverse();
  const firstOwn = order.findIndex((frame) => frame.inApp);
  // Rows of library code in between become one line each.
  const parts: ({ kind: "frame"; frame: Frame; index: number } | { kind: "library"; frames: Frame[]; index: number })[] = [];
  order.forEach((frame, index) => {
    if (frame.inApp || all || firstOwn < 0) return parts.push({ kind: "frame", frame, index });
    const last = parts.at(-1);
    if (last?.kind === "library") return last.frames.push(frame);
    return parts.push({ kind: "library", frames: [frame], index });
  });
  return (
    <ol className="stack">
      {parts.map((part) =>
        part.kind === "frame" ? (
          <FrameRow key={part.index} frame={part.frame} open={open && part.index === Math.max(0, firstOwn)} />
        ) : (
          <li key={part.index} className="library">
            <button type="button" onClick={() => setAll(true)}>{count(part.frames.length, "call")} in {libraries(part.frames)}</button>
          </li>
        ),
      )}
    </ol>
  );
}

/** "express, router and 2 more" */
function libraries(frames: Frame[]): string {
  const names = [...new Set(frames.map((frame) => {
    const path = frame.path ?? frame.file;
    return /(?:node_modules|site-packages|dist-packages)\/((?:@[^/]+\/)?[^/]+)/.exec(path)?.[1]?.replace(/\.py$/, "") ?? (path.startsWith("node:") ? "Node.js" : "libraries");
  }))];
  return names.length <= 2 ? names.join(" and ") : `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}

function FrameRow({ frame, open }: { frame: Frame; open: boolean }): ReactElement {
  const place = [frame.file, frame.line, frame.column].filter((part) => part !== undefined && part !== "").join(":");
  const head = (
    <>
      <code className="fn">{frame.fn && frame.fn !== "?" ? frame.fn : "anonymous function"}</code>
      <span className="file" title={frame.path ?? frame.file}>{place}</span>
    </>
  );
  const hasMore = frame.code !== undefined || frame.vars || frame.built;
  if (!hasMore) return <li className={frame.inApp ? "frame own" : "frame"}><div className="frame-head plain">{head}</div></li>;
  return (
    <li className={frame.inApp ? "frame own" : "frame"}>
      <details open={open}>
        <summary className="frame-head">{head}</summary>
        {frame.code !== undefined && <Code frame={frame} />}
        {frame.vars && (
          <dl className="vars">
            {Object.entries(frame.vars).map(([name, value]) => <div key={name}><dt>{name}</dt><dd><Value value={value} /></dd></div>)}
          </dl>
        )}
        {frame.built && <p className="built">In the built file: {frame.built.fn && frame.built.fn !== "?" ? `${frame.built.fn}, ` : ""}{frame.built.file}:{frame.built.line}:{frame.built.column}</p>}
      </details>
    </li>
  );
}

function Code({ frame }: { frame: Frame }): ReactElement {
  const before = frame.before ?? [];
  const lines = [...before, frame.code!, ...(frame.after ?? [])];
  const first = (frame.line ?? before.length + 1) - before.length;
  return (
    // Long lines are scrolled sideways, which has to be possible with the keyboard as well.
    <div className="code" tabIndex={0} role="group" aria-label="Source code">
      <table>
        <tbody>
          {lines.map((line, index) => (
            <tr key={index} className={index === before.length ? "crash" : undefined}>
              <th scope="row">{first + index}</th>
              <td><pre>{line || " "}</pre></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
