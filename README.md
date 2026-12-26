# Faultline

Self-hosted error tracking in one process and one file. It understands the official Sentry SDKs: change the DSN in your app, and nothing else.

![The issue list. Each issue has a trace of its events, all on one time axis, and releases are lines through all of them](docs/issues.png)

- **Groups crashes by the code that failed**, not by line numbers or messages. It shows why, and you can merge and split by hand.
- **Shows the original code** of minified scripts, with source maps.
- **Notices what matters:** a new issue, a resolved one that is back in a later release, and an unusual number of events.
- **Removes secrets before anything is written to disk**, and really deletes what is too old.
- **Shows everything on one time axis.** What broke with release 2.4.0 stands in one column.

It is meant for small teams who want to know what fails, and find a full Sentry installation too heavy for that.

## Try it

You need [Node.js](https://nodejs.org) 22.18 or newer.

```sh
git clone https://github.com/MohamedElGourany/faultline
cd faultline && npm install     # also builds it
npm run demo
```

Or without cloning, `npx github:MohamedElGourany/faultline demo`. It fetches the same tools to build it, about 250 MB.

The demo prints an address and a password. It is filled with two weeks of invented errors, and starts a small broken shop that uses the real Sentry SDKs. Its customers run into known bugs all the time, and after about 25 seconds into a new one. You can also open the shop and break things yourself.

## Use it

```sh
node dist/cli.js start --data /var/lib/faultline/faultline.db --public-url https://errors.example.com --trust-proxy
```

It listens on 127.0.0.1:9550. Put a proxy such as Caddy or nginx in front of it for HTTPS. `--trust-proxy` takes the address of a visitor from the proxy, and slowing down failed logins depends on that. The first start prints a link to create your account. After you add a project, the page shows its DSN:

```js
Sentry.init({ dsn: "https://3f0c...@errors.example.com/1", release: "shop@1.4.0" });
```

With `npm link`, the command is just `faultline`. For monitoring, `/health` answers with the number of waiting events.

| Command | |
| --- | --- |
| `faultline start` | runs the server |
| `faultline sourcemaps inject ./dist` | gives each script an id that its errors carry |
| `faultline sourcemaps upload ./dist` | uploads scripts and source maps, by that id or by release and path |
| `faultline user add ann@example.com` | prints a link with which Ann chooses a password |
| `faultline backup copy.db` | copies the database while the server runs |
| `faultline help` | lists all commands, options and environment variables |

**Search** takes words and pairs, such as `is:open release:1.4 url:checkout browser:Safari* !user:ann@example.com`. There are also `first-release:`, `assigned:me`, `events:>100`, `seen:<24h`, `has:`, and every tag that your app sets.

**Alerts** go to a webhook in the format of Slack, or by mail with `FAULTLINE_SMTP_URL` and `FAULTLINE_MAIL_FROM`.

## How it works

```mermaid
flowchart LR
  A[Your app with a Sentry SDK] -->|envelope| R[Accept: check, remove secrets]
  R -->|commit, then answer 200| I[(Inbox)]
  I --> P[Second thread: source maps, grouping, regressions, spikes]
  P -->|one transaction| D[(Issues and events)]
  D --> W[Web app]
  D --> O[Alerts]
```

Inbox, issues and events are tables in the same SQLite file.

**An event is confirmed after it is on disk, and filed exactly once.** Events that arrive together share one commit. Filing an event and taking it out of the inbox is one transaction. A test kills the server with `SIGKILL` four times under load and compares: in one run 1,353 events were confirmed, and all of them were there afterwards, once each.

**Tells SDKs what it does not want.** Faultline keeps errors and messages. For everything else, such as traces, sessions and replays, it uses the rate limits of the protocol, so that SDKs stop collecting it.

**Counts belong to groups, and an issue is a set of groups.** So merging and separating issues loses nothing. A split is remembered as a rule for future events.

**Late source maps still help.** If a map is uploaded after an event came, the event becomes readable when someone opens it.

[DESIGN.md](DESIGN.md) explains the hard parts, what holds when something fails, and what was left out.

## Is the grouping good?

`npm run eval` checks it with labelled events, which are all invented: [a set](eval/cases.txt) that I used to choose the rules, and [a second one](eval/unseen.txt) that I wrote afterwards. "Right" are bugs whose events form exactly one group. Precision says how many of the pairs that were put together belong together, and recall how many that belong together were put together.

```
eval/cases.txt: 96 events of 54 bugs

rule                                 groups  right  precision  recall     F1
Faultline                                54     48       0.94    0.96   0.95
type and message                         66     32       0.74    0.61   0.67
type and line of the crash               78     18       0.65    0.28   0.39

eval/unseen.txt: 51 events of 31 bugs

rule                                 groups  right  precision  recall     F1
Faultline                                31     28       0.91    0.95   0.93
type and message                         38     13       0.53    0.43   0.47
type and line of the crash               41     13       0.62    0.38   0.47
```

At first sight of the second set, F1 was 0.86. It led to three more rules, so it is not unseen any more. The same person wrote the rules and the cases, so expect less on your own errors. The command also lists every mistake. The typical one: if all your requests go through one function that raises `ApiError`, their failures end up together. Split that group by callers, and it stays split.

## Numbers

`npm run bench` sends 100,000 invented events of 7.7 kB, each with twelve frames and ten breadcrumbs, over 32 connections. On a virtual machine with 2 cores that was busy with other work, and with the sender on the same machine:

```
confirmed   917 events per second, median 27.0 ms, 99% within 101.9 ms, longest 204.9 ms, 0 refused
filed       916 events per second, 0 were still waiting when the last one was confirmed
request     1,282 bytes per event, compressed by the sender
memory      77 MB idle, 204 MB at most
file        92 MB, 915 bytes per event, of which 741 are its content
queries     issue list 2.2 ms, search with three conditions 1.7 ms, issue 17.3 ms, event 10.1 ms
```

The times are those of a server at its limit, not of a single event. The events resemble each other, so real ones will take more space. Source maps need more memory while they are read. How fast a commit is depends on the disk.

A new project accepts 1,000 events per minute, which you can change. Above that, SDKs are told to pause.

## Limits

- Errors and messages only: no performance data, session replays, cron monitoring, attachments or user feedback.
- Readable stack traces for JavaScript only. Python, Ruby, PHP and similar SDKs send readable ones anyway. Native crashes and ProGuard are not supported.
- One server for one file. There is no replication. Use `faultline backup`, or a tool such as Litestream.
- Removing secrets works by field names and known formats. A password in the middle of a sentence is not recognised, and neither are names or addresses. IP addresses are not stored unless you ask for them, but one inside a message stays there.
- A search for `release:1.4 browser:Safari*` finds issues that occurred in both, not necessarily at once.
- Tested with `@sentry/node` and Express, `@sentry/browser` in Chromium, and `sentry-sdk` for Python with Flask, in the versions in the lock files. Other SDKs speak the same protocol, but I have not tried them. The web app has been tested in Chromium only.
- `node:sqlite` is still called experimental by Node.js. It saves a native dependency, and all of its use is in [one file](src/store/db.ts).

## Alternatives

These projects also accept events from Sentry SDKs, and all have more users and more history than this one.

- **[Sentry](https://github.com/getsentry/self-hosted)** itself, if you want traces, replays, many integrations and support, or have many teams. It can be self-hosted, as a set of many services.
- **[GlitchTip](https://glitchtip.com)**, if you also want uptime checks and some performance data, and are fine with running PostgreSQL.
- **[Bugsink](https://www.bugsink.com)** is the closest to Faultline: errors only, and easy to host. Choose it if you want something proven, or prefer Python.

Faultline is not connected to Sentry. It implements the ingestion part of the [public protocol](https://develop.sentry.dev/sdk/).

## Development

```sh
npm run test:setup   # once: installs the Python SDK into .venv
npm test             # everything except the browser tests of the web app
npm run test:e2e     # the web app in Chromium, after `npm run build` and `npx playwright install chromium`
npm run typecheck
npx vite             # the web app with live reload on port 9559, next to a running server
```

`npm test` also opens Chromium for the test of the browser SDK.

MIT licensed.
