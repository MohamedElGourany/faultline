import { useEffect, useState, type FormEvent, type ReactElement, type ReactNode } from "react";
import { call } from "../api.ts";
import { go } from "../router.ts";
import { Mark } from "../shell.tsx";

/** A form that says what went wrong, and cannot be sent twice at the same time. */
export function Form({ action, onSubmit, children }: { action: string; onSubmit(values: Record<string, string>): Promise<void>; children: ReactNode }): ReactElement {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const form = event.currentTarget;
    setBusy(true);
    setProblem("");
    try {
      await onSubmit(Object.fromEntries([...new FormData(form)].map(([key, value]) => [key, String(value)])));
    } catch (error) {
      setProblem((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="form" onSubmit={(event) => void submit(event)}>
      {children}
      {problem && <p className="problem" role="alert">{problem}</p>}
      <div className="buttons"><button type="submit" className="primary" disabled={busy}>{action}</button></div>
    </form>
  );
}

export function Field({ label, hint, ...input }: { label: string; hint?: string; name: string; type?: string; defaultValue?: string | number; autoComplete?: string; required?: boolean; minLength?: number; autoFocus?: boolean; placeholder?: string; min?: number; max?: number }): ReactElement {
  return (
    <label className="field">
      <span>{label}</span>
      <input required {...input} aria-describedby={hint ? `${input.name}-hint` : undefined} />
      {hint && <small id={`${input.name}-hint`}>{hint}</small>}
    </label>
  );
}

function Gate({ title, children }: { title: string; children: ReactNode }): ReactElement {
  useEffect(() => void (document.title = "Faultline"), []);
  return (
    <main className="gate">
      <p className="gate-brand"><Mark /> Faultline</p>
      <h1>{title}</h1>
      {children}
    </main>
  );
}

const PASSWORD_HINT = "At least 10 characters. A few random words are easy to remember.";

export function Login({ onDone }: { onDone(): Promise<void> }): ReactElement {
  return (
    <Gate title="Log in">
      <Form action="Log in" onSubmit={async ({ email, password }) => { await call("POST", "/login", { email, password }); await onDone(); }}>
        <Field label="Email address" name="email" type="email" autoComplete="username" autoFocus />
        <Field label="Password" name="password" type="password" autoComplete="current-password" />
      </Form>
      <p className="hint">Forgot the password? An administrator can give you a new link.</p>
    </Gate>
  );
}

/** The secret of the link stands behind "#", so that it never reaches a server log. */
const secret = (): string => location.hash.slice(1);

export function Setup({ onDone }: { onDone(): Promise<void> }): ReactElement {
  if (!secret()) {
    return <Gate title="Almost there"><p>This server has no account yet. Open the link that it printed when it started. That way, only whoever runs the server can create the first account.</p></Gate>;
  }
  return (
    <Gate title="Create the first account">
      <p>It will be an administrator, who can add projects and people.</p>
      <Form action="Create account" onSubmit={async (values) => { await call("POST", "/setup", { ...values, token: secret() }); history.replaceState(null, "", "/"); await onDone(); go("/"); }}>
        <Field label="Your name" name="name" autoComplete="name" autoFocus />
        <Field label="Email address" name="email" type="email" autoComplete="username" />
        <Field label="Password" name="password" type="password" autoComplete="new-password" minLength={10} hint={PASSWORD_HINT} />
      </Form>
    </Gate>
  );
}

export function Welcome({ onDone }: { onDone(): Promise<void> }): ReactElement {
  const [person, setPerson] = useState<{ email: string; name: string }>();
  const [problem, setProblem] = useState("");
  useEffect(() => {
    call<{ email: string; name: string }>("GET", `/invites/${encodeURIComponent(secret() || "none")}`).then(setPerson, (error: Error) => setProblem(error.message));
  }, []);
  if (problem) return <Gate title="This link does not work"><p>{problem}</p></Gate>;
  if (!person) return <Gate title="One moment"><p /></Gate>;
  return (
    <Gate title={`Hello, ${person.name}`}>
      <p>Choose a password for {person.email}.</p>
      <Form action="Save password" onSubmit={async ({ password }) => { await call("POST", `/invites/${encodeURIComponent(secret())}`, { password }); history.replaceState(null, "", "/"); await onDone(); go("/"); }}>
        <input type="email" name="username" value={person.email} autoComplete="username" readOnly hidden />
        <Field label="Password" name="password" type="password" autoComplete="new-password" minLength={10} hint={PASSWORD_HINT} autoFocus />
      </Form>
    </Gate>
  );
}
