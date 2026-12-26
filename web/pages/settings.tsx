import { useEffect, useState, type ReactElement } from "react";
import type { ProjectSettings } from "../../src/store/projects.ts";
import { call, useQuery } from "../api.ts";
import { ago, count, number, version } from "../format.ts";
import { Confirm } from "../parts/dialog.tsx";
import { Copy, Secret } from "../parts/secret.tsx";
import { go } from "../router.ts";
import type { Shell } from "../shell.tsx";
import { Field, Form } from "./account.tsx";

interface Project {
  slug: string;
  name: string;
  settings: ProjectSettings;
  keys: { key: string; active: boolean; dsn: string; createdAt: number }[];
  members: { id: number; name: string; email: string; isAdmin: boolean; isMember: boolean }[];
  channels: { id: number; kind: "webhook" | "email"; target: string; onNew: boolean; onRegression: boolean; onSpike: boolean; recent: { id: number; state: string; error: string | null; title: string; createdAt: number; attempts: number }[] }[];
  uploadTokens: { id: string; name: string; createdAt: number; usedAt: number | null }[];
  builds: { id: number; path: string; release: string | null; debugId: string | null; bytes: number; createdAt: number }[];
  dropped: { reason: string; category: string; quantity: number }[];
  unprocessed: { id: number; receivedAt: number; error: string }[];
}

const SNIPPETS: [string, (dsn: string) => string][] = [
  ["Node.js", (dsn) => `// npm install @sentry/node\nimport * as Sentry from "@sentry/node";\n\nSentry.init({\n  dsn: "${dsn}",\n  release: "shop@1.0.0",\n});`],
  ["Browser", (dsn) => `// npm install @sentry/browser\nimport * as Sentry from "@sentry/browser";\n\nSentry.init({\n  dsn: "${dsn}",\n  release: "shop@1.0.0",\n});`],
  ["Python", (dsn) => `# pip install sentry-sdk\nimport sentry_sdk\n\nsentry_sdk.init(\n    dsn="${dsn}",\n    release="shop@1.0.0",\n)`],
];

export function SettingsPage({ project: slug, shell }: { project: string; shell: Shell }): ReactElement {
  const { data, error, reload } = useQuery<Project>(`/projects/${slug}`);
  const people = useQuery<{ people: { id: number; name: string; isAdmin: boolean }[] }>(shell.user.isAdmin ? "/people" : null);
  const [language, setLanguage] = useState("Node.js");
  const [token, setToken] = useState("");
  const [deleting, setDeleting] = useState(false);
  useEffect(() => void (document.title = `Settings of ${shell.projectName(slug)}`), [slug, shell]);
  if (error) return <main className="plain"><p className="problem">{error.message}</p></main>;
  if (!data) return <main className="plain" aria-busy="true" />;

  const admin = shell.user.isAdmin;
  const path = `/projects/${slug}`;
  const failed = (problem: Error): void => shell.say(problem.message);
  const change = (method: string, rest: string, body: unknown, text: string): void =>
    void call(method, path + rest, body).then(() => { shell.say(text); void reload(); }, failed);
  const dsn = data.keys.find((key) => key.active)?.dsn ?? "";
  const others = (people.data?.people ?? []).filter((person) => !person.isAdmin && !data.members.some((member) => member.id === person.id));

  return (
    <main className="plain settings">
      <h1>Settings</h1>
      <section>
        <h2>Connect an app</h2>
        <p>Any official Sentry SDK works. Give it this DSN, and change nothing else.</p>
        {data.keys.map((key) => (
          <p key={key.key} className={key.active ? "copyable" : "copyable off"}>
            <code>{key.dsn}</code>
            {key.active && <Copy text={key.dsn} />}
            {admin && data.keys.length > 1 && <button type="button" onClick={() => change("PATCH", `/keys/${key.key}`, { active: !key.active }, key.active ? "Turned off" : "Turned on")}>{key.active ? "Turn off" : "Turn on"}</button>}
          </p>
        ))}
        <div className="choices" role="group" aria-label="Language">
          {SNIPPETS.map(([name]) => <button key={name} type="button" aria-pressed={language === name} onClick={() => setLanguage(name)}>{name}</button>)}
        </div>
        <pre className="snippet" tabIndex={0}>{SNIPPETS.find(([name]) => name === language)![1](dsn)}</pre>
        {admin && <p><button type="button" onClick={() => change("POST", "/keys", {}, "Second DSN added")}>Add another DSN</button> <span className="hint">To replace one: add the new, deploy it, then turn off the old.</span></p>}
      </section>

      <section>
        <h2>Alerts</h2>
        <p>A message when an issue is new, comes back after it was resolved, or suddenly happens much more often than usual.</p>
        <ul className="channels">
          {data.channels.map((channel) => (
            <li key={channel.id}>
              <p><strong>{channel.kind === "email" ? "Email" : "Webhook"}</strong> <code>{channel.target}</code></p>
              <p className="hint">{[channel.onNew && "new issues", channel.onRegression && "issues that come back", channel.onSpike && "spikes"].filter(Boolean).join(", ") || "nothing"}</p>
              {channel.recent.length > 0 && (
                <ul className="deliveries">
                  {channel.recent.map((delivery) => <li key={delivery.id}>{delivery.title}: {delivery.state === "sent" ? "sent" : delivery.state === "failed" ? `failed, ${delivery.error}` : delivery.error ? `will be tried again, ${delivery.error}` : "waiting"}, {ago(delivery.createdAt)}</li>)}
                </ul>
              )}
              {admin && (
                <div className="buttons">
                  <button type="button" onClick={() => change("POST", `/channels/${channel.id}/test`, {}, "Test alert sent")}>Send a test</button>
                  <button type="button" onClick={() => change("DELETE", `/channels/${channel.id}`, undefined, "Removed")}>Remove</button>
                </div>
              )}
            </li>
          ))}
        </ul>
        {admin && (
          <Form key={data.channels.length} action="Add alert" onSubmit={async (values) => {
            await call("POST", `${path}/channels`, { kind: values.kind, target: values.target, onNew: values.onNew === "on", onRegression: values.onRegression === "on", onSpike: values.onSpike === "on" });
            shell.say("Added");
            await reload();
          }}>
            <fieldset className="inline">
              <legend className="unseen">How</legend>
              <label className="check"><input type="radio" name="kind" value="webhook" defaultChecked /> Webhook, in the format of Slack</label>
              <label className="check"><input type="radio" name="kind" value="email" /> Email</label>
            </fieldset>
            <Field label="Address" name="target" autoComplete="off" placeholder="https://hooks.slack.com/services/... or team@example.com" />
            <fieldset className="inline">
              <legend className="unseen">When</legend>
              <label className="check"><input type="checkbox" name="onNew" defaultChecked /> New issues</label>
              <label className="check"><input type="checkbox" name="onRegression" defaultChecked /> Issues that come back</label>
              <label className="check"><input type="checkbox" name="onSpike" defaultChecked /> Spikes</label>
            </fieldset>
          </Form>
        )}
      </section>

      <section>
        <h2>Privacy</h2>
        <p>Passwords, tokens, cookies, card numbers and similar values are removed before anything is written to disk. That cannot be turned off.</p>
        {admin ? (
          <Form action="Save" onSubmit={async (values) => {
            const list = (text = ""): string[] => text.split(/[\s,]+/).filter(Boolean);
            await call("PATCH", path, { settings: { removeFields: list(values.removeFields), keepFields: list(values.keepFields), storeIp: values.storeIp === "on", retentionDays: Number(values.retentionDays), eventsPerMinute: Number(values.eventsPerMinute) } });
            shell.say("Saved. It applies to events from now on.");
            await reload();
          }}>
            <Field label="Also remove these fields" name="removeFields" required={false} defaultValue={data.settings.removeFields.join(", ")} autoComplete="off" placeholder="iban, birth_date" hint="Matches any field whose name contains it: iban also removes customerIban." />
            <Field label="Keep these fields" name="keepFields" required={false} defaultValue={data.settings.keepFields.join(", ")} autoComplete="off" hint="For harmless fields that only sound secret, such as csrf_enabled." />
            <label className="check"><input type="checkbox" name="storeIp" defaultChecked={data.settings.storeIp} /> Store IP addresses</label>
            <Field label="Delete events after this many days" name="retentionDays" type="number" min={1} max={3650} defaultValue={data.settings.retentionDays} />
            <Field label="Events per minute" name="eventsPerMinute" type="number" min={1} max={1_000_000} defaultValue={data.settings.eventsPerMinute} hint="Above this, SDKs are told to pause. This protects the disk from an error in a loop." />
          </Form>
        ) : <p>Events are deleted after {data.settings.retentionDays} days. IP addresses are {data.settings.storeIp ? "stored" : "not stored"}.</p>}
      </section>

      <section>
        <h2>Source maps</h2>
        <p>Upload them when you build, and stack traces show the original code of minified scripts.</p>
        <pre className="snippet" tabIndex={0}>{`faultline sourcemaps inject ./dist\nFAULTLINE_TOKEN=... faultline sourcemaps upload ./dist --url ${location.origin}`}</pre>
        {token && <Secret title="Your new upload token" text={token}>It is shown only now. Keep it where your builds keep their secrets.</Secret>}
        <ul className="tokens">
          {data.uploadTokens.map((item) => (
            <li key={item.id}>
              <span><strong>{item.name}</strong>, {item.usedAt ? `last used ${ago(item.usedAt)}` : "never used"}</span>
              {admin && <button type="button" onClick={() => change("DELETE", `/upload-tokens/${item.id}`, undefined, "Token removed")}>Remove</button>}
            </li>
          ))}
        </ul>
        {admin && (
          <Form key={data.uploadTokens.length} action="Create upload token" onSubmit={async ({ name }) => {
            setToken((await call<{ token: string }>("POST", `${path}/upload-tokens`, { name })).token);
            await reload();
          }}>
            <Field label="What it is for" name="name" autoComplete="off" placeholder="GitHub Actions" />
          </Form>
        )}
        {data.builds.length > 0 && (
          <details>
            <summary>{count(data.builds.length, "recent upload")}</summary>
            <div className="scroll"><table>
              <thead><tr><th scope="col">Script</th><th scope="col">Release</th><th scope="col">Size</th><th scope="col">Uploaded</th></tr></thead>
              <tbody>{data.builds.map((build) => <tr key={build.id}><td title={build.debugId ?? undefined}>{build.path}</td><td>{build.release ? version(build.release) : "–"}</td><td>{number(Math.ceil(build.bytes / 1000))} kB</td><td>{ago(build.createdAt)}</td></tr>)}</tbody>
            </table></div>
          </details>
        )}
      </section>

      <section>
        <h2>Members</h2>
        <ul className="tokens">
          {data.members.map((member) => (
            <li key={member.id}>
              <span><strong>{member.name}</strong> {member.email}{member.isAdmin && ", administrator"}</span>
              {admin && member.isMember && <button type="button" onClick={() => change("DELETE", `/members/${member.id}`, undefined, "Removed")}>Remove</button>}
            </li>
          ))}
        </ul>
        {admin && others.length > 0 && (
          <Form action="Add to the project" onSubmit={async ({ person }) => { await call("PUT", `${path}/members/${person}`, {}); await Promise.all([reload(), people.reload()]); }}>
            <label className="field"><span>Person</span><select name="person">{others.map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}</select></label>
          </Form>
        )}
      </section>

      <section>
        <h2>What was not stored</h2>
        <p>In the last 30 days. Faultline keeps errors and messages only, and tells SDKs not to send anything else.</p>
        {data.dropped.length > 0 ? (
          <table>
            <thead><tr><th scope="col">Reason</th><th scope="col">Kind</th><th scope="col">Number</th></tr></thead>
            <tbody>{data.dropped.map((item) => <tr key={`${item.reason} ${item.category}`}><td>{item.reason.replaceAll("_", " ")}</td><td>{item.category.replaceAll("_", " ")}</td><td>{number(item.quantity)}</td></tr>)}</tbody>
          </table>
        ) : <p className="nothing">Nothing was left out.</p>}
        {data.unprocessed.length > 0 && (
          <>
            <h3>Events that could not be processed</h3>
            <ul>{data.unprocessed.map((item) => <li key={item.id}>{ago(item.receivedAt)}: {item.error}</li>)}</ul>
          </>
        )}
      </section>

      {admin && (
        <section>
          <h2>Name</h2>
          <Form action="Rename" onSubmit={async ({ name }) => { await call("PATCH", path, { name }); await shell.reloadProjects(); shell.say("Renamed"); }}>
            <Field label="Name" name="name" autoComplete="off" defaultValue={data.name} />
          </Form>
          <p><button type="button" className="danger" onClick={() => setDeleting(true)}>Delete this project</button></p>
        </section>
      )}
      {deleting && (
        <Confirm title={`Delete ${data.name}?`} action="Delete project and events" onClose={() => setDeleting(false)} onConfirm={() => void call("DELETE", path).then(async () => { await shell.reloadProjects(); shell.say("Deleted"); go("/"); }, failed)}>
          <p>All its issues and events are deleted, and its DSN stops working. This cannot be undone.</p>
        </Confirm>
      )}
    </main>
  );
}
