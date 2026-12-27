-- Whether a renewal of Plus was paid for, which raises how much extra hours may cost a month.
ALTER TABLE subscriptions ADD COLUMN renewed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN renewed INTEGER NOT NULL DEFAULT 0;
