-- Migration: 0018_apple_transaction_ownership
-- Description: One account per Apple original transaction id, with an audit trail of moves
--
-- Existing rows that share a transaction id are resolved deterministically before the
-- unique index is created. For each shared id the single holder kept is the one with a
-- current (active/trialing) subscription, then the latest period end, then the most
-- recently updated, then the lowest subscription id. Every other holder is downgraded to
-- free/expired and loses the transaction id. No user or subscription rows are deleted.

UPDATE users
SET subscription_tier = 'free', storage_limit_bytes = 0
WHERE id IN (
  SELECT user_id FROM (
    SELECT user_id, ROW_NUMBER() OVER (
      PARTITION BY apple_original_transaction_id
      ORDER BY (status IN ('active', 'trialing')) DESC, current_period_end DESC, updated_at DESC, id ASC
    ) AS rn
    FROM subscriptions
    WHERE apple_original_transaction_id IS NOT NULL
  ) WHERE rn > 1
);

UPDATE subscriptions
SET tier = 'free', status = 'expired', apple_original_transaction_id = NULL,
    apple_product_id = NULL, trial_ends_at = NULL, updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE id IN (
  SELECT id FROM (
    SELECT id, ROW_NUMBER() OVER (
      PARTITION BY apple_original_transaction_id
      ORDER BY (status IN ('active', 'trialing')) DESC, current_period_end DESC, updated_at DESC, id ASC
    ) AS rn
    FROM subscriptions
    WHERE apple_original_transaction_id IS NOT NULL
  ) WHERE rn > 1
);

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
