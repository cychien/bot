-- Each Polar subscription as its own newest event left it, so events that arrive late or out of order are settled per
-- subscription. The account's plan and period are derived from them.
CREATE TABLE subscriptions (
  id TEXT PRIMARY KEY,
  account TEXT NOT NULL REFERENCES accounts (id),
  state TEXT NOT NULL,
  period_start INTEGER,
  period_end INTEGER,
  ends_at INTEGER,
  modified_at INTEGER NOT NULL
);
CREATE INDEX subscriptions_account ON subscriptions (account);

-- When a cancelled Plus stops, and whether a renewal waits for its payment. `monthly_cap_usd` and `plan_at` are no
-- longer read; they stay for the Worker of before this migration.
ALTER TABLE accounts ADD COLUMN plan_ends_at INTEGER;
ALTER TABLE accounts ADD COLUMN payment_due INTEGER NOT NULL DEFAULT 0;
