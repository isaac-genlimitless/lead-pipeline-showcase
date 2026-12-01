// SQLite via Node's built-in node:sqlite. One file, no native build step.
import { DatabaseSync } from "node:sqlite";
import { env } from "./config";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS leads (
  id              TEXT PRIMARY KEY,
  platform        TEXT NOT NULL,
  handle          TEXT NOT NULL,
  conversation_id TEXT,
  first_name      TEXT,
  email           TEXT,
  phone           TEXT,
  stage           TEXT NOT NULL,
  stage_history   TEXT NOT NULL DEFAULT '[]',   -- JSON [{stage, at}]
  call_at         TEXT,
  call_uri        TEXT,                         -- the Calendly invitee behind call_at
  sms_opt_out     INTEGER NOT NULL DEFAULT 0,
  business_json   TEXT,                         -- IntakeProfile after onboarding
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE (platform, handle)
);
CREATE INDEX IF NOT EXISTS leads_email ON leads (email);

CREATE TABLE IF NOT EXISTS messages (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  lead_id TEXT NOT NULL REFERENCES leads(id),
  role    TEXT NOT NULL CHECK (role IN ('prospect', 'setter')),
  text    TEXT NOT NULL,
  at      TEXT NOT NULL
);

-- One row per message actually sent, so nothing is ever sent twice.
CREATE TABLE IF NOT EXISTS sends (
  lead_id  TEXT NOT NULL,
  channel  TEXT NOT NULL CHECK (channel IN ('email', 'sms')),
  template TEXT NOT NULL,
  at       TEXT NOT NULL,
  PRIMARY KEY (lead_id, channel, template)
);

-- Webhook providers retry. This makes every handler idempotent.
CREATE TABLE IF NOT EXISTS seen_events (
  source   TEXT NOT NULL,
  event_id TEXT NOT NULL,
  at       TEXT NOT NULL,
  PRIMARY KEY (source, event_id)
);

-- Every outbound call. In showcase mode this is the only place they go.
CREATE TABLE IF NOT EXISTS outbox (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  target  TEXT NOT NULL,
  payload TEXT NOT NULL,
  dry_run INTEGER NOT NULL,
  status  INTEGER,
  at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS provision_jobs (
  id         TEXT PRIMARY KEY,
  lead_id    TEXT NOT NULL,
  status     TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

let db: DatabaseSync | null = null;

export function getDb() {
  if (!db) {
    db = new DatabaseSync(env.DB_PATH);
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(SCHEMA);
  }
  return db;
}

/** Tests and the demo call this to start from an empty database. */
export function resetDb() {
  db?.close();
  db = null;
  return getDb();
}
