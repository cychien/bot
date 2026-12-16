-- Plus's billing period as Polar's subscription names it, and when the plan was last written, so a webhook delivered
-- late never undoes a newer one.
ALTER TABLE accounts ADD COLUMN period_start INTEGER;
ALTER TABLE accounts ADD COLUMN period_end INTEGER;
ALTER TABLE accounts ADD COLUMN plan_at INTEGER;
