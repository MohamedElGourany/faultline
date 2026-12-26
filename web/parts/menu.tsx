import { useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";

export interface MenuItem {
  text: string;
  hint?: string;
  chosen?: boolean;
  act(): void;
}

/** A button that opens a list of choices. Arrow keys move, Escape closes. */
export function Menu({ label, items, children, disabled, className, open: controlled, onOpenChange }: {
  label?: string;
  items: MenuItem[];
  children: ReactNode;
  disabled?: boolean;
  className?: string;
  open?: boolean;
  onOpenChange?(open: boolean): void;
}): ReactElement {
  const [own, setOwn] = useState(false);
  const open = controlled ?? own;
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const change = (next: boolean): void => {
    setOwn(next);
    onOpenChange?.(next);
  };
  const latest = useRef(change);
  latest.current = change;

  useEffect(() => {
    if (!open) return undefined;
    root.current?.querySelector<HTMLElement>("[aria-checked=true], [role^=menuitem]")?.focus();
    const outside = (event: PointerEvent): void => {
      if (!root.current?.contains(event.target as Node)) latest.current(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  return (
    <div className="menu" ref={root}>
      <button type="button" ref={button} className={className} aria-haspopup="menu" aria-expanded={open} aria-label={label} disabled={disabled} onClick={() => change(!open)}>
        {children}
        <svg className="caret" viewBox="0 0 10 6" width="10" height="6" aria-hidden="true"><path d="m1 1 4 4 4-4" /></svg>
      </button>
      {open && (
        <div
          role="menu"
          className="menu-list"
          onKeyDown={(event) => {
            const all = [...event.currentTarget.querySelectorAll<HTMLElement>("[role^=menuitem]")];
            const at = all.indexOf(document.activeElement as HTMLElement);
            const move: Record<string, number> = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: all.length - 1 };
            if (event.key in move) {
              event.preventDefault();
              all.at(move[event.key]! % all.length)?.focus();
            } else if (event.key === "Escape" || event.key === "Tab") {
              event.preventDefault();
              change(false);
              button.current?.focus();
            }
          }}
        >
          {items.map((item) => (
            <button
              key={item.text}
              type="button"
              role={item.chosen === undefined ? "menuitem" : "menuitemradio"}
              aria-checked={item.chosen}
              tabIndex={-1}
              onClick={() => {
                change(false);
                button.current?.focus();
                item.act();
              }}
            >
              {item.text}
              {item.hint && <small>{item.hint}</small>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
