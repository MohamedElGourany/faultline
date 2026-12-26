import { useEffect, type ReactElement } from "react";
import { call } from "../api.ts";
import { ago, count } from "../format.ts";
import { go, Link } from "../router.ts";
import type { Shell } from "../shell.tsx";
import { Field, Form } from "./account.tsx";

export function ProjectsPage({ shell }: { shell: Shell }): ReactElement {
  useEffect(() => {
    document.title = "Faultline";
    void shell.reloadProjects();
  }, []);
  return (
    <main className="plain">
      <h1>Projects</h1>
      {shell.projects.length > 0 ? (
        <ul className="projects">
          {shell.projects.map((project) => (
            <li key={project.slug}>
              <Link to={`/${project.slug}`}>{project.name}</Link>
              <span>{project.open === 0 ? "No open issues" : count(project.open, "open issue")}</span>
              <span>{project.lastEvent ? `last event ${ago(project.lastEvent)}` : "waiting for the first event"}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p>{shell.user.isAdmin ? "Each app or service gets its own project, with its own DSN." : "You are not a member of any project yet. An administrator can add you."}</p>
      )}
      {shell.user.isAdmin && (
        <section>
          <h2>Add a project</h2>
          <Form action="Add project" onSubmit={async ({ name }) => {
            const { slug } = await call<{ slug: string }>("POST", "/projects", { name });
            await shell.reloadProjects();
            go(`/${slug}/settings`);
          }}>
            <Field label="Name" name="name" autoComplete="off" placeholder="Shop" />
          </Form>
        </section>
      )}
    </main>
  );
}
