-- Migration 0020: when the owner was emailed about an abuse report. NULL: the hourly job still has to send it.
ALTER TABLE abuse_reports ADD COLUMN alerted_at INTEGER;
