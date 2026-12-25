-- Who signed in with Google without an invite: one row per Google identity.
CREATE TABLE waitlist (
  subject TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  joined_at INTEGER NOT NULL
);
CREATE INDEX waitlist_joined ON waitlist (joined_at);

-- The Google identity an invite is kept for; null is whoever holds its link.
ALTER TABLE invites ADD COLUMN subject TEXT;
CREATE INDEX invites_subject ON invites (subject);

-- The mail that tells them: when it was last tried, and `sent` or why it did not go out, once that is known.
ALTER TABLE invites ADD COLUMN mail_at INTEGER;
ALTER TABLE invites ADD COLUMN mail_result TEXT;

-- What the owner sets on /admin: `free_places`, the most accounts there may be that pay for no plan, open invites included.
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
