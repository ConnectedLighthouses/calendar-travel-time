# Decisions

Newest first. Each entry says what was decided, why, and what would reopen it.

## 2026-12-17: Defer two small fixes (log time zones, Sleep events as destinations)

**Status:** deferred. Not built.

Both came up while dry-running the transit route details (#3). Neither changes what
appears in the calendar today, so they wait.

### 1. Log times in the script's time zone

- **What happens:** in the execution log, the "📍 … at HH:MM" and "(leaves HH:MM)" lines
  use the script time zone (London, from `appsscript.json`). The route lines in the
  same log, and in the block's description, use the event's own time zone. For an event
  abroad the two disagree by the time difference (e.g. "at 11:00" next to trains at 18:30
  for a 19:00 Hong Kong event).
- **Impact:** log only. Calendar times and descriptions are correct.
- **Fix if reopened:** format those log lines in `dest.start.timeZone` and name the zone
  when it differs from the script's. Requires re-pasting `Code.gs`.
- **Reopen if:** a dry-run log for a trip abroad causes confusion again.

### 2. Sleep events are routed as destinations

- **What happens:** every timed event with a location is a destination, including the
  Sleep event (`SLEEP_EVENT_NAME`), which has a location to say where you wake up.
  When Sleep is the first located event of its day, the origin is its own location,
  the route is 0 min and it is skipped. Costs ~2 Routes API calls per Sleep event per
  run (within the free tier).
- **Risk:** if a located event comes before Sleep on the same day (e.g. drinks
  00:30–01:45, Sleep at 02:00, or a Sleep event starting before midnight), the script
  adds a "Travel time" block before Sleep, duplicating what Go Home does.
- **Fix if reopened:** exclude Sleep events from destinations in `run()` (as Go Home
  events already are). They still set the next morning's origin. Trade-off: no
  automatic block for getting back to where you sleep; Go Home covers that on request.
  Requires re-pasting `Code.gs`.
- **Reopen if:** an unexpected travel block appears before a Sleep event, or Sleep
  events start being placed before midnight.
