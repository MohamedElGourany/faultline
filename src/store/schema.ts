/**
 * Each entry brings the file from one version to the next, and is never changed once it was released.
 *
 * Counts are kept per group and not per issue. An issue is a set of groups, so merging two issues and taking them apart
 * again only changes to which issue a group belongs, and loses nothing.
 */
export const migrations: string[] = [
  `
  CREATE TABLE user (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    password TEXT,
    is_admin INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE session (
    token BLOB PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES user ON DELETE CASCADE,
    csrf TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX session_user ON session (user_id);
  CREATE TABLE invite (
    token BLOB PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES user ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  ) WITHOUT ROWID;

  CREATE TABLE project (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    settings TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE project_key (
    key TEXT PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES project ON DELETE CASCADE,
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE member (
    project_id INTEGER NOT NULL REFERENCES project ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES user ON DELETE CASCADE,
    PRIMARY KEY (project_id, user_id)
  ) WITHOUT ROWID;
  CREATE INDEX member_user ON member (user_id);
  CREATE TABLE upload_token (
    token BLOB PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES project ON DELETE CASCADE,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    used_at INTEGER
  ) WITHOUT ROWID;

  -- Events that were accepted and wait to be processed. A row leaves in the transaction that stores its event.
  CREATE TABLE inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES project ON DELETE CASCADE,
    received_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    body TEXT NOT NULL
  );
  CREATE INDEX inbox_project ON inbox (project_id);
  CREATE TABLE unprocessed (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES project ON DELETE CASCADE,
    received_at INTEGER NOT NULL,
    error TEXT NOT NULL,
    body TEXT NOT NULL
  );
  CREATE INDEX unprocessed_project ON unprocessed (project_id);

  CREATE TABLE release (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES project ON DELETE CASCADE,
    version TEXT NOT NULL,
    first_seen INTEGER NOT NULL,
    UNIQUE (project_id, version)
  );
  CREATE TABLE issue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES project ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'ignored')),
    title TEXT NOT NULL,
    detail TEXT NOT NULL,
    place TEXT NOT NULL,
    level TEXT NOT NULL,
    platform TEXT NOT NULL,
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    events INTEGER NOT NULL DEFAULT 0,
    users INTEGER NOT NULL DEFAULT 0,
    first_release INTEGER REFERENCES release ON DELETE SET NULL,
    last_release INTEGER REFERENCES release ON DELETE SET NULL,
    assignee INTEGER REFERENCES user ON DELETE SET NULL,
    resolved_at INTEGER,
    -- The fix is in every release after this one. Without a release, only the time counts.
    resolved_after INTEGER REFERENCES release ON DELETE SET NULL,
    regressed_at INTEGER,
    regressions INTEGER NOT NULL DEFAULT 0,
    spike_at INTEGER
  );
  CREATE INDEX issue_by_time ON issue (project_id, status, last_seen);
  CREATE INDEX issue_first_release ON issue (first_release);
  CREATE INDEX issue_last_release ON issue (last_release);
  CREATE INDEX issue_resolved_after ON issue (resolved_after);
  CREATE INDEX issue_assignee ON issue (assignee);

  -- "group" is a word of SQL.
  CREATE TABLE grouping (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES project ON DELETE CASCADE,
    hash BLOB NOT NULL,
    issue_id INTEGER REFERENCES issue ON DELETE CASCADE,
    -- If set, events with this hash go to finer groups instead.
    split_by TEXT CHECK (split_by IN ('message', 'callers', 'transaction')),
    method TEXT NOT NULL,
    parts TEXT,
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    events INTEGER NOT NULL DEFAULT 0,
    UNIQUE (project_id, hash)
  );
  CREATE INDEX grouping_issue ON grouping (issue_id);
  CREATE TABLE event (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES project ON DELETE CASCADE,
    uid BLOB NOT NULL,
    grouping_id INTEGER NOT NULL REFERENCES grouping ON DELETE CASCADE,
    time INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    release_id INTEGER REFERENCES release ON DELETE SET NULL,
    by_message BLOB NOT NULL,
    by_callers BLOB NOT NULL,
    by_transaction BLOB NOT NULL,
    body BLOB NOT NULL,
    UNIQUE (project_id, uid)
  );
  CREATE INDEX event_grouping ON event (grouping_id, id);
  CREATE INDEX event_received ON event (project_id, received_at);
  CREATE TABLE grouping_hour (
    grouping_id INTEGER NOT NULL REFERENCES grouping ON DELETE CASCADE,
    hour INTEGER NOT NULL,
    events INTEGER NOT NULL,
    PRIMARY KEY (grouping_id, hour)
  ) WITHOUT ROWID;
  CREATE TABLE grouping_tag (
    grouping_id INTEGER NOT NULL REFERENCES grouping ON DELETE CASCADE,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    events INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    PRIMARY KEY (grouping_id, key, value)
  ) WITHOUT ROWID;
  CREATE TABLE grouping_user (
    grouping_id INTEGER NOT NULL REFERENCES grouping ON DELETE CASCADE,
    who TEXT NOT NULL,
    events INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    PRIMARY KEY (grouping_id, who)
  ) WITHOUT ROWID;
  CREATE TABLE activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    issue_id INTEGER NOT NULL REFERENCES issue ON DELETE CASCADE,
    user_id INTEGER REFERENCES user ON DELETE SET NULL,
    time INTEGER NOT NULL,
    kind TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX activity_issue ON activity (issue_id);
  CREATE INDEX activity_user ON activity (user_id);

  -- What was not stored, and why: by the server, or by the SDK according to its reports.
  CREATE TABLE dropped (
    project_id INTEGER NOT NULL REFERENCES project ON DELETE CASCADE,
    day INTEGER NOT NULL,
    reason TEXT NOT NULL,
    category TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    PRIMARY KEY (project_id, day, reason, category)
  ) WITHOUT ROWID;

  CREATE TABLE build_file (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES project ON DELETE CASCADE,
    debug_id TEXT,
    release TEXT,
    dist TEXT,
    path TEXT NOT NULL,
    -- The last part of the path.
    name TEXT NOT NULL,
    script BLOB NOT NULL,
    map BLOB NOT NULL,
    bytes INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX build_file_debug_id ON build_file (project_id, debug_id);
  CREATE INDEX build_file_release ON build_file (project_id, release, name);

  CREATE TABLE channel (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES project ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('webhook', 'email')),
    target TEXT NOT NULL,
    on_new INTEGER NOT NULL,
    on_regression INTEGER NOT NULL,
    on_spike INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX channel_project ON channel (project_id);
  -- Written in the transaction that found the reason for the alert, and sent afterwards.
  CREATE TABLE delivery (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id INTEGER NOT NULL REFERENCES channel ON DELETE CASCADE,
    issue_id INTEGER REFERENCES issue ON DELETE CASCADE,
    -- One alert for one reason: the same key is never written twice.
    reason TEXT NOT NULL,
    message TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'sent', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL,
    error TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE (channel_id, reason)
  );
  CREATE INDEX delivery_waiting ON delivery (next_at) WHERE state = 'waiting';
  CREATE INDEX delivery_issue ON delivery (issue_id);
  `,
];
