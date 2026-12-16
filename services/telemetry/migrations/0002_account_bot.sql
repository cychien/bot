ALTER TABLE events ADD COLUMN account TEXT NOT NULL DEFAULT 'owner';
ALTER TABLE events ADD COLUMN bot TEXT;
ALTER TABLE events ADD COLUMN resolved_bot TEXT GENERATED ALWAYS AS (
  coalesce(bot, CASE
    WHEN machine GLOB 'bot-[a-z0-9]*' AND length(machine) <= 44 AND substr(machine, 5) NOT GLOB '*[^a-z0-9_-]*' THEN substr(machine, 5)
    WHEN machine GLOB 'project-[a-z0-9]*' AND length(machine) <= 48 AND substr(machine, 9) NOT GLOB '*[^a-z0-9_-]*' THEN substr(machine, 9)
    ELSE machine
  END)
) VIRTUAL;
CREATE INDEX events_account_ts ON events (account, ts);
CREATE INDEX events_account_bot_ts ON events (account, resolved_bot, ts);
CREATE INDEX events_account_session ON events (account, session, ts);
CREATE INDEX events_account_event ON events (account, event, ts);
DROP INDEX events_ts;
DROP INDEX events_session;
DROP INDEX events_event;
