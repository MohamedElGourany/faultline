import { useEffect, type ReactElement } from "react";
import { useQuery } from "../api.ts";
import { ago, count, day, number, version } from "../format.ts";
import { Link } from "../router.ts";
import type { Shell } from "../shell.tsx";

interface Release {
  version: string;
  firstSeen: number;
  lastSeen: number;
  events: number;
  newCount: number;
  newIssues: { id: number; title: string; detail: string; status: string; events: number }[];
}

export function ReleasesPage({ project, shell }: { project: string; shell: Shell }): ReactElement {
  const { data, error } = useQuery<{ releases: Release[] }>(`/projects/${project}/releases`);
  useEffect(() => void (document.title = `Releases of ${shell.projectName(project)}`), [project, shell]);
  return (
    <main className="plain releases">
      <h1>Releases</h1>
      {error && <p className="problem">{error.message}</p>}
      {data?.releases.length === 0 && <p>No event has named its release yet. Set <code>release</code> where your app starts the SDK. Then resolved issues can tell an old version that still fails from a bug that is back.</p>}
      <ol>
        {data?.releases.map((release) => (
          <li key={release.version}>
            <h2>{version(release.version)}</h2>
            <p className="release-facts">
              {release.version !== version(release.version) && <>{release.version}, </>}
              since {day(release.firstSeen)}. {release.events > 0 ? `${count(release.events, "stored event")}, the last ${ago(release.lastSeen)}.` : "No stored events."}
            </p>
            {release.newCount === 0 ? <p className="nothing">It brought no new issue.</p> : (
              <>
                <h3>{count(release.newCount, "new issue")}</h3>
                <ul>
                  {release.newIssues.map((issue) => (
                    <li key={issue.id} className={issue.status === "open" ? undefined : "settled"}>
                      <Link to={`/${project}/issues/${issue.id}`}><strong>{issue.title}</strong> {issue.detail}</Link>
                      <span>{number(issue.events)}{issue.status !== "open" && `, ${issue.status}`}</span>
                    </li>
                  ))}
                </ul>
                {release.newCount > release.newIssues.length && <p><Link to={`/${project}?search=${encodeURIComponent(`first-release:${release.version}`)}`}>All {release.newCount}</Link></p>}
              </>
            )}
          </li>
        ))}
      </ol>
    </main>
  );
}
