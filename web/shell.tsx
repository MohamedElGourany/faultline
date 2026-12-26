import { useState, type ReactElement, type ReactNode } from "react";
import { call } from "./api.ts";
import { useKeys } from "./keys.ts";
import { Help } from "./parts/dialog.tsx";
import { Menu } from "./parts/menu.tsx";
import { go, Link } from "./router.ts";

export interface Me {
  id: number;
  email: string;
  name: string;
  isAdmin: boolean;
}

export interface ProjectRow {
  slug: string;
  name: string;
  open: number;
  lastEvent: number | null;
}

/** What pages get from the frame around them. */
export interface Shell {
  user: Me;
  projects: ProjectRow[];
  projectName(slug: string): string;
  /** Shows a short message at the bottom. */
  say(text: string): void;
  reloadProjects(): Promise<void>;
}

export function Mark(): ReactElement {
  return (
    <svg className="mark" viewBox="0 0 32 24" width="32" height="24" aria-hidden="true">
      <path className="layers" d="M1 7h11M1 12.5h9.5M1 18h8M23.5 9H31M22 14.5h9M20.5 20H31" />
      <path className="fault" d="M20 1 13 23" />
    </svg>
  );
}

export function Frame({ shell, project, section, children }: { shell: Shell; project: string | undefined; section: string; children: ReactNode }): ReactElement {
  const [help, setHelp] = useState(false);
  useKeys({ "?": () => setHelp(true) });
  const logout = (): void => void call("POST", "/logout").finally(() => window.dispatchEvent(new Event("logged-out")));
  return (
    <>
      <a className="skip" href="#content">Skip to the content</a>
      <header className="top">
        <Link to="/" className="home" aria-label="Faultline, all projects"><Mark /><span>Faultline</span></Link>
        {project && (
          <>
            <Menu className="project-choice" items={shell.projects.map((item) => ({ text: item.name, chosen: item.slug === project, act: () => go(`/${item.slug}`) }))}>
              {shell.projectName(project)}
            </Menu>
            <nav aria-label="Project">
              {[["issues", "Issues", ""], ["releases", "Releases", "/releases"], ["settings", "Settings", "/settings"]].map(([key, name, path]) => (
                <Link key={key} to={`/${project}${path}`} aria-current={section === key ? "page" : undefined}>{name}</Link>
              ))}
            </nav>
          </>
        )}
        <div className="top-end">
          <button type="button" className="quiet keys-button" onClick={() => setHelp(true)}>Keys</button>
          <Menu className="quiet" items={[...(shell.user.isAdmin ? [{ text: "People", act: () => go("/people") }] : []), { text: "All projects", act: () => go("/") }, { text: "Log out", hint: shell.user.email, act: logout }]}>
            {shell.user.name}
          </Menu>
        </div>
      </header>
      <div id="content" tabIndex={-1}>{children}</div>
      {help && <Help onClose={() => setHelp(false)} />}
    </>
  );
}
