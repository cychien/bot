CREATE TABLE events (
  id INTEGER PRIMARY KEY,
  ts INTEGER NOT NULL,
  received INTEGER NOT NULL,
  machine TEXT NOT NULL,
  source TEXT,
  event TEXT NOT NULL,
  session TEXT,
  agent TEXT,
  tool TEXT,
  skill TEXT,
  model TEXT,
  cost_usd REAL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  duration_ms REAL,
  success INTEGER,
  attrs TEXT NOT NULL
);
CREATE INDEX events_ts ON events (ts);
CREATE INDEX events_session ON events (session, ts);
CREATE INDEX events_event ON events (event, ts);
CREATE INDEX events_skill ON events (skill, ts);
