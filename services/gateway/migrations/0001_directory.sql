CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  plan TEXT NOT NULL DEFAULT 'free',
  monthly_cap_usd REAL,
  polar_customer TEXT UNIQUE,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  created_at INTEGER NOT NULL
);

CREATE TABLE identities (
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  account TEXT NOT NULL REFERENCES accounts (id),
  user TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (provider, subject)
);
CREATE INDEX identities_account ON identities (account);

CREATE TABLE invites (
  code TEXT PRIMARY KEY,
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_by TEXT REFERENCES accounts (id),
  used_at INTEGER
);

CREATE TABLE routes (
  provider TEXT NOT NULL,
  external TEXT NOT NULL,
  account TEXT NOT NULL REFERENCES accounts (id),
  grant_id TEXT NOT NULL,
  PRIMARY KEY (provider, external, account)
);

INSERT INTO accounts (id, email, name, plan, created_at) VALUES ('owner', '', 'Owner', 'founder', unixepoch() * 1000);
