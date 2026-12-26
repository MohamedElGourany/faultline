import { useState, type ReactElement, type ReactNode } from "react";

export function Copy({ text }: { text: string }): ReactElement {
  const [copied, setCopied] = useState(false);
  const copy = async (): Promise<void> => {
    await navigator.clipboard.writeText(text);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };
  // The clipboard only exists on secure pages. The text can still be selected.
  return navigator.clipboard ? <button type="button" onClick={() => void copy()}>{copied ? "Copied" : "Copy"}</button> : <></>;
}

/** Something that is shown once and never again. */
export function Secret({ title, text, children }: { title: string; text: string; children: ReactNode }): ReactElement {
  return (
    <section className="secret" role="status">
      <h2>{title}</h2>
      <p className="copyable"><code>{text}</code><Copy text={text} /></p>
      <p>{children}</p>
    </section>
  );
}
