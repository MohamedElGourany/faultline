import type { ReactElement } from "react";

/** Data of any shape, as text. Nothing in it is ever a link, because an address in an event can be a trap. */
export function Value({ value }: { value: unknown }): ReactElement {
  if (value === "[removed]" || value === "[Filtered]") return <em className="removed" title="Removed before it was stored">removed</em>;
  if (typeof value === "string") return <span className="text">{value}</span>;
  if (typeof value !== "object" || value === null) return <span className="text">{String(value)}</span>;
  const text = JSON.stringify(value, null, 1);
  if (text.length < 80) return <span className="text">{JSON.stringify(value)}</span>;
  return (
    <details className="data">
      <summary>{Array.isArray(value) ? `${value.length} items` : `${Object.keys(value).length} fields`}</summary>
      <pre>{JSON.stringify(value, null, 2)}</pre>
    </details>
  );
}

export function Fields({ title, entries }: { title: string; entries: [string, unknown][] }): ReactElement | null {
  if (entries.length === 0) return null;
  return (
    <section className="fields">
      <h3>{title}</h3>
      <dl>
        {entries.map(([name, value], index) => <div key={index}><dt>{name}</dt><dd><Value value={value} /></dd></div>)}
      </dl>
    </section>
  );
}
