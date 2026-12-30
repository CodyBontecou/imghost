-- Migration 0019: one row per file blocked as suspected CSAM, kept until NCMEC accepts the report.
-- The file itself is kept in the private EVIDENCE bucket under `evidence_key`.
CREATE TABLE IF NOT EXISTS csam_reports (
  id              TEXT    NOT NULL PRIMARY KEY,
  user_id         TEXT    NOT NULL, -- no foreign key: the record must outlive the account
  account_email   TEXT,             -- NULL for anonymous accounts
  file_hash       TEXT    NOT NULL, -- SHA-256 of the file as it was uploaded
  file_name       TEXT    NOT NULL,
  content_type    TEXT    NOT NULL,
  uploader_ip     TEXT,
  uploaded_at     INTEGER NOT NULL,
  detected_by     TEXT    NOT NULL,
  file_url        TEXT,             -- where the file was public; NULL when it was blocked during the upload
  viewed          INTEGER NOT NULL DEFAULT 0, -- 1 when a person at imghost looked at the file
  evidence_key    TEXT,             -- NULL when the file could not be kept
  -- pending: nothing usable at NCMEC yet. finishing: everything sent, only /finish is unconfirmed.
  status          TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'finishing', 'reported')),
  ncmec_report_id TEXT,
  attempts        INTEGER NOT NULL DEFAULT 0,
  last_attempt_at INTEGER,
  last_error      TEXT,
  alerted_at      INTEGER,          -- when the owner was last emailed that this report is stuck
  reported_at     INTEGER,
  UNIQUE (user_id, file_hash)       -- an app retrying the same upload is one report
);
CREATE INDEX IF NOT EXISTS idx_csam_reports_status ON csam_reports(status);
