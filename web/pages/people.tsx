import { useEffect, useState, type ReactElement } from "react";
import { call, useQuery } from "../api.ts";
import { Confirm } from "../parts/dialog.tsx";
import { Secret } from "../parts/secret.tsx";
import type { Shell } from "../shell.tsx";
import { Field, Form } from "./account.tsx";

interface Person {
  id: number;
  email: string;
  name: string;
  isAdmin: boolean;
  active: boolean;
  projects: string[];
}

export function PeoplePage({ shell }: { shell: Shell }): ReactElement {
  const { data, error, reload } = useQuery<{ people: Person[] }>("/people");
  const [link, setLink] = useState<{ name: string; link: string }>();
  const [leaving, setLeaving] = useState<Person>();
  useEffect(() => void (document.title = "People – Faultline"), []);
  const failed = (problem: Error): void => shell.say(problem.message);
  return (
    <main className="plain">
      <h1>People</h1>
      {error && <p className="problem">{error.message}</p>}
      {link && <Secret title={`Give this link to ${link.name}`} text={link.link}>It works once, for seven days, and lets them choose a password.</Secret>}
      <ul className="people">
        {data?.people.map((person) => (
          <li key={person.id}>
            <div>
              <strong>{person.name}</strong> {person.email}
              <p>{person.isAdmin ? "Administrator, sees all projects" : person.projects.length > 0 ? `Member of ${person.projects.map(shell.projectName).join(", ")}` : "Not a member of any project"}{!person.active && ". Has no password yet"}</p>
            </div>
            <div className="buttons">
              <button type="button" onClick={() => void call<{ link: string }>("POST", `/people/${person.id}/link`, {}).then((answer) => setLink({ name: person.name, link: answer.link }), failed)}>New link</button>
              {person.id !== shell.user.id && <button type="button" onClick={() => setLeaving(person)}>Remove</button>}
            </div>
          </li>
        ))}
      </ul>
      <section>
        <h2>Add someone</h2>
        <Form action="Add" onSubmit={async ({ email, name, admin }) => {
          const answer = await call<{ link: string }>("POST", "/people", { email, name, isAdmin: admin === "on" });
          setLink({ name: name || email!, link: answer.link });
          await reload();
        }}>
          <Field label="Name" name="name" autoComplete="off" />
          <Field label="Email address" name="email" type="email" autoComplete="off" />
          <label className="check"><input type="checkbox" name="admin" /> Administrator: sees all projects, and changes settings and people</label>
        </Form>
      </section>
      {leaving && (
        <Confirm title={`Remove ${leaving.name}?`} action="Remove" onClose={() => setLeaving(undefined)} onConfirm={() => void call("DELETE", `/people/${leaving.id}`).then(() => reload(), failed)}>
          <p>They are logged out at once. Issues that were assigned to them belong to nobody then.</p>
        </Confirm>
      )}
    </main>
  );
}
