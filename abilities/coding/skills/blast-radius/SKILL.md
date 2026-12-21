# Trace the impact of a change

Find who writes, reads and stores the changing data. Search for the wire name, config key or database column as well as the code symbol. A local edit may only need a caller search.

For a contract change, trace an ordinary request and a failure. Could an older client, cached value or queued job still rely on the old behavior? Turn material risks into compatibility measures or regression tests.

If callers ship together, migrate them together and retire the old path. Otherwise, decide what evidence would make removal safe.
