-- Migration: 0018_apple_transaction_ownership
-- Description: One account per Apple original transaction id, with an audit trail of moves
-- NOTE: fails if several subscriptions already share a transaction id; resolve those first.

CREATE TABLE IF NOT EXISTS apple_transaction_transfers (
  id TEXT PRIMARY KEY,
  apple_original_transaction_id TEXT NOT NULL,
  from_user_id TEXT NOT NULL,
  to_user_id TEXT NOT NULL,
  transferred_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_apple_transfers_txn_time
  ON apple_transaction_transfers(apple_original_transaction_id, transferred_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_subscriptions_apple_transaction_unique
  ON subscriptions(apple_original_transaction_id)
  WHERE apple_original_transaction_id IS NOT NULL;
