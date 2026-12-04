CREATE TABLE company_state (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  device_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  commit_sequence INTEGER NOT NULL DEFAULT 0
) STRICT;

-- The request and authenticated holder are kept with the original receipt.
CREATE TABLE command_receipts (
  company_id TEXT NOT NULL,
  source_device_id TEXT NOT NULL,
  principal TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  source_generation INTEGER NOT NULL,
  command_id TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  request_json TEXT NOT NULL,
  caller_json TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  commit_sequence INTEGER NOT NULL UNIQUE,
  PRIMARY KEY (company_id, source_device_id, principal, subject_id, source_generation, command_id)
) STRICT;

-- Domains own the content and version of each row, including mailboxes and pending wakeups.
CREATE TABLE current_rows (
  domain TEXT NOT NULL,
  id TEXT NOT NULL,
  version INTEGER NOT NULL,
  value_json TEXT NOT NULL,
  commit_sequence INTEGER NOT NULL,
  PRIMARY KEY (domain, id)
) STRICT;
CREATE INDEX current_rows_sequence ON current_rows(domain, commit_sequence, id);

CREATE TABLE events (
  event_id TEXT NOT NULL PRIMARY KEY,
  commit_sequence INTEGER NOT NULL,
  event_json TEXT NOT NULL
) STRICT;
CREATE INDEX events_sequence ON events(commit_sequence);

CREATE TABLE outbox (
  action_id TEXT NOT NULL PRIMARY KEY,
  command_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  commit_sequence INTEGER NOT NULL
) STRICT;

PRAGMA user_version = 1;
