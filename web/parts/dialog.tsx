import { useEffect, useRef, type ReactElement, type ReactNode } from "react";

export function Dialog({ title, children, onClose }: { title: string; children: ReactNode; onClose(): void }): ReactElement {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    if (!dialog.open) dialog.showModal();
  }, []);
  return (
    <dialog ref={ref} onClose={onClose} aria-labelledby="dialog-title" onClick={(event) => event.target === ref.current && ref.current.close()}>
      <div className="dialog-body">
        <h2 id="dialog-title">{title}</h2>
        {children}
      </div>
    </dialog>
  );
}

/** Asks before something that cannot be undone. The button says what it will do. */
export function Confirm({ title, children, action, onConfirm, onClose }: { title: string; children: ReactNode; action: string; onConfirm(): void; onClose(): void }): ReactElement {
  return (
    <Dialog title={title} onClose={onClose}>
      {children}
      <div className="buttons">
        <button type="button" className="danger" onClick={() => { onClose(); onConfirm(); }}>{action}</button>
        <button type="button" onClick={onClose} autoFocus>Keep it</button>
      </div>
    </Dialog>
  );
}

const KEYS: [string, string][] = [
  ["j, k", "next and previous issue"],
  ["Enter", "open the issue"],
  ["x", "select the issue"],
  ["e", "resolve"],
  ["i", "ignore"],
  ["a", "assign"],
  ["m", "merge the selected issues"],
  [".", "show new issues in the list"],
  ["/", "search"],
  ["n, p", "newer and older event"],
  ["u", "back to the list"],
  ["?", "this list"],
];

export function Help({ onClose }: { onClose(): void }): ReactElement {
  return (
    <Dialog title="Keys" onClose={onClose}>
      <dl className="keys">
        {KEYS.map(([key, meaning]) => (
          <div key={key}><dt>{key.split(", ").map((part) => <kbd key={part}>{part}</kbd>)}</dt><dd>{meaning}</dd></div>
        ))}
      </dl>
      <div className="buttons"><button type="button" onClick={onClose} autoFocus>Close</button></div>
    </Dialog>
  );
}
