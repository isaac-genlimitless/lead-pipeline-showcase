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
  call_booked_at  TEXT,                         -- when that booking was made
  profile_json    TEXT,                         -- JSON: everything the AOP sent about the person
  crm_contact_id  TEXT,                         -- the CRM record contact.lookup matched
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

-- CRM commands that must happen once (start a booking's reminders, cancel them, start onboarding).
-- A row is written only once the CRM accepts the command, so a failed one is retried with the
-- provider's retry of the webhook that asked for it.
CREATE TABLE IF NOT EXISTS crm_commands (
  lead_id TEXT NOT NULL,
  command TEXT NOT NULL,
  at      TEXT NOT NULL,
  PRIMARY KEY (lead_id, command)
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

-- What the assistant has raised. One row per problem (key), kept while it lasts.
CREATE TABLE IF NOT EXISTS insights (
  key        TEXT PRIMARY KEY,
  source     TEXT NOT NULL CHECK (source IN ('rules', 'claude')),
  kind       TEXT NOT NULL CHECK (kind IN ('challenge', 'pattern', 'suggestion')),
  severity   TEXT NOT NULL CHECK (severity IN ('high', 'medium', 'low')),
  title      TEXT NOT NULL,
  detail     TEXT NOT NULL,
  suggestion TEXT NOT NULL,
  lead_ids   TEXT NOT NULL DEFAULT '[]',
  status     TEXT NOT NULL CHECK (status IN ('open', 'resolved', 'dismissed')),
  first_seen TEXT NOT NULL,
  last_seen  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS provision_jobs (
  id         TEXT PRIMARY KEY,
  lead_id    TEXT NOT NULL,
  status     TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

// Columns added after the first release. CREATE TABLE IF NOT EXISTS leaves an existing file
// untouched, so a database saved by an older version gets them here.
const ADDED_COLUMNS = { leads: ["call_uri TEXT", "call_booked_at TEXT", "profile_json TEXT", "crm_contact_id TEXT"] };

function migrate(d: DatabaseSync) {
  for (const [table, cols] of Object.entries(ADDED_COLUMNS)) {
    const have = new Set((d.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
    for (const col of cols) if (!have.has(col.split(" ")[0])) d.exec(`ALTER TABLE ${table} ADD COLUMN ${col}`);
  }
}

let db: DatabaseSync | null = null;

export function getDb() {
  if (!db) {
    db = new DatabaseSync(env.DB_PATH);
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(SCHEMA);
    migrate(db);
  }
  return db;
}

/** Tests and the demo call this to start from an empty database. */
export function resetDb() {
  db?.close();
  db = null;
  return getDb();
}
