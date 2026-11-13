#!/usr/bin/env node
// Retired in plugin 0.3.0 (sessions no longer file briefs). Sessions started on an older version
// still have this Stop hook registered and run it from here, so it stays as a no-op until they
// restart: a missing file made every turn end with a module-not-found error.
process.exit(0);
