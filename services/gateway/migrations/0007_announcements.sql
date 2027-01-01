-- What the owner tells everyone who uses Bucky: on a card in the client, and then on its page of all updates. A draft
-- shows only to the founder, and a withdrawn one to nobody.
CREATE TABLE announcements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  details TEXT,
  image TEXT,
  shown_on TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  published_at INTEGER,
  withdrawn_at INTEGER
);
CREATE TABLE announcements_seen (
  account TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  announcement INTEGER NOT NULL REFERENCES announcements (id) ON DELETE CASCADE,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (account, announcement)
) WITHOUT ROWID;
