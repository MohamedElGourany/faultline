import { useRef, useState, useSyncExternalStore, type CSSProperties, type PointerEvent, type ReactElement } from "react";
import type { Axis } from "../../src/store/issues.ts";
import { count, dayOfWeek, hour, shortDay, version } from "../format.ts";

/**
 * A record of events over time, drawn like the trace of a seismograph: one stroke for each slot, the same length
 * above and below a line that stands for silence.
 *
 * All traces of a list share one time axis, and a release is a line through all of them. What broke together, or
 * broke with a release, is then in one column.
 */
export function Trace({ values, axis, height, label }: { values: number[]; axis: Axis; height: number; label: string }): ReactElement {
  // One event alone is not a disturbance, so it does not get the full height.
  const max = Math.max(12, ...values);
  const width = 100 / values.length;
  const middle = height / 2;
  const reach = middle - 4;
  const strokes = values.flatMap((value, slot) => {
    if (value === 0) return [];
    // By the square root, so that single events stay visible next to a spike.
    const half = Math.max(1.5, Math.sqrt(value / max) * reach);
    return [<rect key={slot} x={`${slot * width + width * 0.2}%`} width={`${width * 0.6}%`} y={middle - half} height={half * 2} rx={1.2} />];
  });
  return (
    <svg className="trace" height={height} role="img" aria-label={label}>
      <line className="silence" x1="0" x2="100%" y1={middle} y2={middle} />
      {axis.releases.map((release) => {
        const x = `${position(release.at, axis)}%`;
        return <line key={release.version} className="release-line" x1={x} x2={x} y1="0" y2={height} />;
      })}
      {strokes}
    </svg>
  );
}

const position = (time: number, axis: Axis): number => ((time - axis.start) / (axis.end - axis.start)) * 100;

/** In words, for those who do not see the drawing. */
export function describeTrace(values: number[], axis: Axis): string {
  const total = values.reduce((sum, value) => sum + value, 0);
  if (total === 0) return "No events in this time";
  const top = values.indexOf(Math.max(...values));
  return `${count(total, "event")} in this time, most of them ${slotName(top, axis)} (${values[top]})`;
}

export function slotName(slot: number, axis: Axis): string {
  const start = axis.start + slot * axis.slot;
  return `${shortDay(start)}, ${hour(start)} to ${hour(start + axis.slot)}`;
}

const phone = window.matchMedia("(max-width: 760px)");

/** On a phone, there is room for less. The style sheet has the same limit. */
export function useNarrow(): boolean {
  return useSyncExternalStore(
    (changed) => {
      phone.addEventListener("change", changed);
      return () => phone.removeEventListener("change", changed);
    },
    () => phone.matches,
  );
}

/** Days or hours below or above traces, and the names of releases. */
export function TimeAxis({ axis }: { axis: Axis }): ReactElement {
  const room = useNarrow() ? 26 : 13;
  const hours = (axis.end - axis.start) / 3_600_000;
  const step = hours <= 24 ? 6 : hours <= 168 ? 24 : 120;
  const ticks: { at: number; text: string }[] = [];
  const first = new Date(axis.start);
  first.setHours(hours <= 24 ? Math.ceil((first.getHours() + 1) / 6) * 6 : 24, 0, 0, 0);
  for (const at = first; at.getTime() < axis.end; at.setHours(at.getHours() + step)) {
    ticks.push({ at: at.getTime(), text: hours <= 24 ? hour(at.getTime()) : dayOfWeek(at.getTime()) });
  }
  // Two releases close to each other would write over each other. The later one is more interesting.
  const releases = axis.releases.map((release) => ({ ...release, x: position(release.at, axis) }));
  const named = releases.filter((release, index) => (releases[index + 1]?.x ?? 200) - release.x > room);
  return (
    <div className="axis" aria-hidden="true">
      {named.map((release) => (
        <span key={release.version} className={release.x > 85 ? "axis-release at-end" : "axis-release"} style={{ "--x": `${release.x}%` } as CSSProperties} title={release.version}>
          {version(release.version)}
        </span>
      ))}
      {ticks.map((tick) => {
        const x = position(tick.at, axis);
        return x > 93 ? null : <span key={tick.at} className="axis-tick" style={{ "--x": `${x}%` } as CSSProperties}>{tick.text}</span>;
      })}
    </div>
  );
}

export interface Pointer {
  slot: number;
  /** Where the line stands, in percent. */
  x: number;
}

/** Follows the pointer over a trace, slot by slot. */
export function usePointer(axis: Axis | undefined): { pointer: Pointer | undefined; follow: { onPointerMove(event: PointerEvent<HTMLElement>): void; onPointerLeave(): void } } {
  const [pointer, setPointer] = useState<Pointer>();
  const last = useRef(-1);
  return {
    pointer,
    follow: {
      onPointerMove(event) {
        if (!axis) return;
        const box = event.currentTarget.getBoundingClientRect();
        const slots = Math.round((axis.end - axis.start) / axis.slot);
        const slot = Math.min(slots - 1, Math.max(0, Math.floor(((event.clientX - box.left) / box.width) * slots)));
        if (slot === last.current) return;
        last.current = slot;
        setPointer({ slot, x: ((slot + 0.5) / slots) * 100 });
      },
      onPointerLeave() {
        last.current = -1;
        setPointer(undefined);
      },
    },
  };
}

export function Reading({ pointer, values, axis }: { pointer: Pointer; values: number[]; axis: Axis }): ReactElement {
  return (
    <div className={pointer.x > 60 ? "reading at-end" : "reading"} style={{ "--x": `${pointer.x}%` } as CSSProperties}>
      <strong>{count(values[pointer.slot] ?? 0, "event")}</strong> {slotName(pointer.slot, axis)}
    </div>
  );
}
