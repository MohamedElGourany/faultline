import "@fontsource-variable/archivo/wdth.css";
import "@fontsource-variable/red-hat-mono/wght.css";
import "./style.css";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { call, setCsrf } from "./api.ts";
import { Login, Setup, Welcome } from "./pages/account.tsx";
import { IssuePage } from "./pages/issue.tsx";
import { IssuesPage } from "./pages/issues.tsx";
import { PeoplePage } from "./pages/people.tsx";
import { ProjectsPage } from "./pages/projects.tsx";
import { ReleasesPage } from "./pages/releases.tsx";
import { SettingsPage } from "./pages/settings.tsx";
import { Link, useLocation } from "./router.ts";
import { Frame, type Me, type ProjectRow, type Shell } from "./shell.tsx";

interface SessionInfo {
  user: Me | null;
  csrf: string | null;
  needsSetup: boolean;
}

function App(): ReactElement | null {
  const { path } = useLocation();
  const [session, setSession] = useState<SessionInfo>();
  const [problem, setProblem] = useState("");
  const [projects, setProjects] = useState<ProjectRow[]>();
  const [message, setMessage] = useState("");
  const timer = useRef(0);

  const start = useCallback(async () => {
    try {
      const info = await call<SessionInfo>("GET", "/session");
      setCsrf(info.csrf);
      setProjects(info.user ? (await call<{ projects: ProjectRow[] }>("GET", "/projects")).projects : undefined);
      setSession(info);
    } catch (error) {
      setProblem((error as Error).message);
    }
  }, []);
  useEffect(() => {
    void start();
    const ended = (): void => setSession((before) => (before ? { ...before, user: null } : before));
    window.addEventListener("logged-out", ended);
    return () => window.removeEventListener("logged-out", ended);
  }, [start]);

  const say = useCallback((text: string) => {
    setMessage(text);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setMessage(""), 5000);
  }, []);
  const reloadProjects = useCallback(async () => setProjects((await call<{ projects: ProjectRow[] }>("GET", "/projects")).projects), []);
  const shell = useMemo<Shell | undefined>(
    () => session?.user && projects ? { user: session.user, projects, say, reloadProjects, projectName: (slug) => projects.find((item) => item.slug === slug)?.name ?? slug } : undefined,
    [session, projects, say, reloadProjects],
  );

  if (problem && !session) return <main className="gate"><p className="problem" role="alert">{problem}</p></main>;
  if (!session) return null;
  if (path === "/welcome") return <Welcome onDone={start} />;
  if (session.needsSetup) return <Setup onDone={start} />;
  if (!shell) return <Login onDone={start} />;

  return (
    <>
      <Page path={path} shell={shell} />
      <p className="toast" role="status">{message}</p>
    </>
  );
}

function Page({ path, shell }: { path: string; shell: Shell }): ReactElement {
  const [first, second, third] = path.split("/").filter(Boolean).map(decodeURIComponent);
  const project = shell.projects.find((item) => item.slug === first)?.slug;
  let section = "issues";
  let content: ReactElement;
  if (!first) content = <ProjectsPage shell={shell} />;
  else if (first === "people" && !second) content = <PeoplePage shell={shell} />;
  else if (!project) content = <Missing />;
  else if (!second) content = <IssuesPage key={project} project={project} shell={shell} />;
  else if (second === "issues" && third) content = <IssuePage key={third} project={project} id={third} shell={shell} />;
  else if (second === "releases") [section, content] = ["releases", <ReleasesPage key={project} project={project} shell={shell} />];
  else if (second === "settings") [section, content] = ["settings", <SettingsPage key={project} project={project} shell={shell} />];
  else content = <Missing />;
  return <Frame shell={shell} project={project} section={section}>{content}</Frame>;
}

function Missing(): ReactElement {
  return <main className="plain"><h1>There is nothing here</h1><p>The project may have been deleted, or you are not a member. <Link to="/">All projects</Link></p></main>;
}

createRoot(document.getElementById("root")!).render(<App />);
