# Design

What follows are the parts that were hard to get right, what holds and why, and what was decided against.

## From the request to the issue

| Step | Where | Thread |
| --- | --- | --- |
| Check the key, decompress, parse the envelope | [`protocol/`](src/protocol) | server |
| Bring the event into one shape, without secrets | [`event.ts`](src/protocol/event.ts), [`scrub.ts`](src/privacy/scrub.ts) | server |
| Commit to the inbox, then answer | [`inbox.ts`](src/server/inbox.ts) | server |
| Source maps, grouping, compression | [`processor.ts`](src/process/processor.ts) | worker |
| Store, count, detect regressions and spikes, note down alerts | [`processor.ts`](src/process/processor.ts) | worker |
| Send alerts | [`send.ts`](src/alerts/send.ts) | server |

Two threads, because reading a large source map can take a second, and an SDK should not wait for that. The worker writes in short transactions, and does everything that takes long before it takes the lock.

## No confirmed event is lost

**Invariant 1: a 200 means that the event is in the file.** The answer is sent after the commit, and the connection that writes the inbox runs with `synchronous = FULL`, so the commit includes an fsync of the log. To make that affordable, all events that arrive while a commit runs share the next one (group commit, as in the literature on databases since the 1980s). If the disk is full, the SDK gets a 503.

**Invariant 2: every event in the inbox is filed exactly once.** One transaction stores the event, changes all counts, writes the alerts and deletes the inbox row. It happens completely or not at all. If an SDK gets no answer and sends the event again, the id is found and the copy is only counted as such.

The worker's connection uses `synchronous = NORMAL`. Its last commits can be undone by a power cut, but never without the rows in the inbox coming back: both are in one log, which is always cut at one point.

| What fails | What happens |
| --- | --- |
| The process is killed | Unconfirmed events are lost, as the SDK knows. The rest is in the inbox. [A test](test/durability.test.ts) does this under load. |
| Power cut | The same, as far as the disk keeps its promise about fsync. Not tested. |
| An event makes the code fail | It goes to a table of its own with the error, which the settings show. The others go on. |
| An event kills the thread, for example for lack of memory | The thread starts again and takes the waiting events one at a time, noting each attempt before it begins. After three, the event is put aside. |
| Processing falls behind | At 100,000 waiting events, SDKs are asked to pause. |
| A webhook is down | Five more attempts over eight and a half hours. |

Alerts are an outbox: they are written with the change that caused them, so there is one alert for each reason, also after a crash. Sending is *at least once*. If the process dies between the webhook's answer and noting it down, the message comes twice.

## Secrets never reach the disk

A queue is a file, and so is its write-ahead log. So secrets have to be removed before the event is queued, and not when it is processed. That costs about 0.1 ms per event in the thread that answers requests, and is worth it.

Fields are judged by name (`refresh_token`, `X-Api-Key`) and text by content: known token formats, logins in addresses, pairs such as `password=...`, card numbers with a valid check digit. Text is cleaned before it is cut to length, since half a token does not look like one. The expressions see input from strangers, so none may backtrack more than linearly. Tests run each on 200 kB of its worst case.

A mistake that the test with the real Python SDK found: `http://shop/?token=...` was read as a field `http` with a harmless name, and its value was skipped as a whole. Now only values with a sensitive name are skipped.

**Deleting** has to cover copies. Tags, names of users and the titles of issues come from events. Each such value carries the time at which it last occurred. If that is older than the limit, no remaining event contains it, so it can go without looking into any event. SQLite overwrites deleted content (`secure_delete`), and the log is emptied afterwards. [A test](test/retention.test.ts) searches the raw bytes of the file.

For the same reason, the dictionary that helps to compress events is made of invented text. A real event as the dictionary would compress better, and would live on after it was deleted.

## Grouping

Too few groups hide a new bug inside an old issue. Too many bury it in noise. The rules, in [`grouping/`](src/grouping):

1. If the program sets a fingerprint, that decides. `{{ default }}` stands for the result of the rules below.
2. Otherwise, for each exception from the cause to the last one: its type, and the function in the program's own code closest to the crash.
3. Without a usable stack: the type and the message, with numbers, ids, dates and quoted values replaced.

The details carry most of the result:

- A frame is its file and function. Line numbers never count. Content hashes, release folders, and what compilers add to names are removed.
- `invariant`, `assertPaid` or `raise_for_status` fail on behalf of their caller, so they are passed over.
- A function without a name is told apart by the code of the line.
- If the line raises the error itself, it counts. Two `raise ValueError(...)` in one function are two problems. If the crash was an accident, the line does not count, because it moves and changes.
- Endless recursion stops at a random depth and place. One round of each circle is kept, starting with its smallest name.
- In a group of failures, as from `Promise.any`, neither number nor order counts.
- Minified frames without a source map do not count, since their names change with every build. The message decides then.

**Why only one frame?** `npm run eval -- --variants` compares. With more frames, one broken helper with ten callers becomes ten issues, and a new middleware renames everything. With one, requests that share a wrapper are mixed. On the labelled events, one frame does better (F1 0.95 against 0.86 for two in the first set). But that depends on what the set contains, which is why a group can be split by callers.

**Splitting** needs what the hash left out. Every event stores three more short hashes: of its message, its callers and its route. A split divides a group by one of them, moves the stored events, and leaves a sign at the old hash that points new events to the finer group. That works repeatedly.

The explanation on the page is not written separately. It is the output of the same function, run on the event again.

## Source maps

[`mappings.ts`](src/sourcemaps/mappings.ts) reads the format of ECMA-426. Nearly all numbers in it are differences to the segment before, so there is no way to look up one position without reading everything in front of it. That is done once, into one flat `Int32Array`, with an index of where lines begin. A lookup is a binary search. Index maps are read into the same arrays, with an offset for each section. The tests compare every position in the output of esbuild and webpack with another implementation.

**The name of a function** is not in the map. The crash in `t` maps to a line inside of `total`, and the name at that position belongs to whatever is called there. So the minified script is parsed (with acorn) to find the function around the position, and where its name is written. The map leads from there to the original name. A map without a name for that place still has the source, and the name is read there.

**Finding the right map.** By debug id if possible, an id in the script that the SDK reports with the error. `faultline sourcemaps inject` adds it in the way SDKs expect, in a line of its own, so that the map only has to move down by one line. Otherwise by release and the longest matching end of the path. If two uploads are equally close, none is used: a wrong stack trace is worse than an unreadable one.

## Regressions and spikes

An issue can be resolved "in the next release". It then remembers the latest release. Old versions may go on failing, as they do on phones. Only an event from a later release opens the issue again. "Later" follows semantic versioning if both have a version of the same program, and otherwise which release was seen first. An event without a release cannot be shown to be old, so it counts.

A spike is an hour with at least 20 events and three times the usual number. Usual is the mean per hour over seven days, or over the last day if that is more, so that a level that has been high since yesterday is not news. Busy hours of the day have about twice the mean, which is why the factor is not two. An earlier version also asked for five times the square root of the usual, as statistics on independent events suggest. That never made a difference next to the other two conditions, so it is gone. The alert contains the numbers, and there is at most one a day for each issue.

## Untrusted input

- **Events.** Everything after [`event.ts`](src/protocol/event.ts) works with a fixed shape of limited size. The page shows all of it as text and links none of it. The content security policy allows no inline script, no other hosts and no HTML from strings (Trusted Types). [A test](e2e/app.spec.ts) fills every field with scripts and opens every page.
- **Webhooks** are chosen by people and called by the server. Names are resolved by the server, all addresses have to be public, and the connection goes to the address that was checked, so a name that changes its answer gains nothing. Redirects are not followed.
- **Sessions.** Passwords are hashed with scrypt. Tokens are stored as hashes. Changes need a secret from the page and an `Origin` of our own. Failed logins slow down the account and the address, and are counted before the password is checked, so that a hundred at once do not slip through.
- **The DSN is public** in a web page. It only allows to send. Limits per project, on tags and on releases keep someone with a DSN from filling the server quickly, but such a person can still make noise. A DSN can be replaced.

## Decided against

- **Better compression by sharing stacks between events.** It would save space, and make deleting much harder to get right.
- **Filing events in the request.** Simpler, but then a burst of errors, or one big source map, would slow down the programs that report them.
- **PostgreSQL.** It would allow several servers, and be a second thing to run.
- **`better-sqlite3`.** `node:sqlite` has all that is needed here, without a native module.
- **Grouping by similarity or with a language model.** Nobody could say why two events are together, and the same event could be judged differently tomorrow.
- **An empty answer to unsupported data.** Limits tell SDKs to stop, and the settings show what was dropped.

## Whose ideas these are

- The protocol is Sentry's, from its [public documentation](https://develop.sentry.dev/sdk/). So are fingerprints with `{{ default }}`, debug ids, and grouping by the program's own frames.
- Self-hosted trackers for the same SDKs, [GlitchTip](https://glitchtip.com) and [Bugsink](https://www.bugsink.com), showed that a small one is useful.
- Grouping by the frames next to the crash goes back to work on crash reports: Dang et al., *ReBucket: A Method for Clustering Duplicate Crash Reports Based on Call Stack Similarity* (2012), and Lerch and Mezini, *Finding Duplicates of Your Yet Unwritten Bug Report* (2013).
- The transactional outbox and the inbox that makes receivers idempotent are known patterns. Pat Helland's *Life beyond Distributed Transactions* (2007) explains why they are needed.
- The list draws events like a record section in seismology, in which the traces of many stations share one time axis.

All code is my own.
