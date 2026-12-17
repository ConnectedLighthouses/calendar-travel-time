/**
 * Go Home sizer (Google Apps Script). Lives in the same project as Code.gs and reuses its helpers,
 * but runs on its own trigger: the daily travel-time run never calls it, and it never calls that run.
 *
 * When you add an event titled "Go Home" (any capitalisation) to your primary calendar, this:
 *   - keeps the start time you set (that is when you leave)
 *   - starts the trip from the location of the last event that began before it and ended at most
 *     4 hours before you leave: a Sleep event with a location counts (going home after a sleepover),
 *     and so does a flight's arrival airport; events with no location are skipped
 *   - ends the trip where you sleep that night: a located Sleep event that night, else a
 *     multi-day hotel/trip all-day event covering that night, else HOME_ADDRESS
 *   - stretches the end time to fit the Maps estimate plus a buffer, and notes how in the description
 *
 * Setup: run installGoHomeTrigger once. See README.md at the root of the repository.
 */

const GO_HOME_TITLE        = 'go home';
const GO_HOME_BUFFER_MIN   = 5;    // added on top of the Maps estimate
const GO_HOME_ROUND_MIN    = 5;    // total is rounded up to this step
const GO_HOME_LOOKAHEAD    = 14;   // days ahead to look for Go Home events
const GO_HOME_NOTE_PREFIX  = '🏠 Auto:';
const GO_HOME_FINGERPRINT  = 'goHomeFingerprint'; // private extended property on the event
const NIGHT_ROLLOVER_HOURS = 4;    // before 04:00 still counts as the previous night
const GO_HOME_MAX_GAP_MS   = 4 * 60 * 60 * 1000; // the event you leave from ended at most 4 h before

// ─── Entry points ────────────────────────────────────────────────────────────

/** Run once to install the calendar-change trigger (replaces any existing one), then sizes what's there. */
function installGoHomeTrigger() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'processGoHomeEvents')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('processGoHomeEvents')
    .forUserCalendar(CalendarApp.getDefaultCalendar().getId())
    .onEventUpdated()
    .create();
  log('Go Home trigger installed: runs whenever your primary calendar changes.');
  processGoHomeEvents();
}

/** Called by the trigger on every change to the primary calendar. */
function processGoHomeEvents() {
  // A user lock, not the script lock, so the daily travel-time run never blocks this one
  const lock = LockService.getUserLock();
  if (!lock.tryLock(30000)) {
    log('Another Go Home run is in progress, exiting.');
    return;
  }
  try {
    runGoHome();
  } finally {
    lock.releaseLock();
  }
}

// ─── Main ────────────────────────────────────────────────────────────────────

function runGoHome() {
  CFG = loadConfig();
  const tz = CFG.tz;

  const todayKey     = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
  const startOfToday = Utilities.parseDate(todayKey, tz, 'yyyy-MM-dd');
  const from         = new Date(startOfToday.getTime() - DAY_MS); // yesterday, for after-midnight trips
  const to           = new Date(startOfToday.getTime() + (GO_HOME_LOOKAHEAD + 1) * DAY_MS);

  const goHomes = listPrimaryGoHomes(startOfToday, to);
  if (goHomes.length === 0) return; // most calendar changes end here, with no Maps calls
  log((CFG.dryRun ? '[DRY RUN] nothing will be changed. ' : '') + 'Go Home: ' + goHomes.length + ' event(s) found.');

  const allEvents     = fetchAllEvents(from, to);
  const sleepTonight  = buildSleepTonightMap(allEvents);
  const hotelTonight  = buildHotelTonightMap(allEvents);
  const flightArrival = buildFlightArrivalMap(allEvents);

  goHomes.forEach(goHome => {
    try {
      sizeGoHome(goHome, allEvents, sleepTonight, hotelTonight, flightArrival);
    } catch (err) {
      log('  ✗  Go Home at ' + goHome.start.dateTime + ': ' + err.message);
    }
  });
}

function sizeGoHome(goHome, allEvents, sleepTonight, hotelTonight, flightArrival) {
  const departAt = new Date(goHome.start.dateTime);
  const night    = nightKey(goHome.start.dateTime, goHome.start.timeZone);
  const prev     = findLastEventBefore(goHome, allEvents, flightArrival);

  const rawDest   = sleepTonight.get(night) || hotelTonight.get(night) || CFG.homeAddress;
  const destLabel = rawDest === CFG.homeAddress ? 'home' : 'tonight’s stay';
  const rawOrigin = prev ? (flightArrival.get(prev.start.dateTime) || prev.location.trim()) : null;

  // Skip if nothing that matters changed. This also stops our own edit from looping the trigger.
  const fingerprint = [rawOrigin, rawDest, departAt.getTime(), GO_HOME_BUFFER_MIN].join('|');
  const stored = goHome.extendedProperties && goHome.extendedProperties.private &&
                 goHome.extendedProperties.private[GO_HOME_FINGERPRINT];
  if (stored === fingerprint) return;

  log('  🏠 Go Home at ' + fmtTime(departAt) + ' (' + night + ')');

  if (!prev) {
    writeGoHome(goHome, null, 'no earlier event with a location found, so not resized.', fingerprint);
    return;
  }

  log('     From "' + (prev.summary || '(no title)') + '" to ' + destLabel);
  const places = geocodeAll([rawOrigin, rawDest]);
  const origin = places.get(rawOrigin);
  const dest   = places.get(rawDest);

  // Maps rejects transit departure times in the past
  const departDate = new Date(Math.max(departAt.getTime(), Date.now()));
  let best;
  try {
    best = getBestTravel(origin.routing, dest.routing, null, goHome.start.timeZone, departDate);
  } catch (e) {
    writeGoHome(goHome, null, 'Maps found no route from "' + rawOrigin + '" to ' + destLabel + '.', fingerprint);
    return;
  }
  if (best.minutes === 0) {
    writeGoHome(goHome, null, '"' + (prev.summary || '(no title)') + '" is already at ' + destLabel +
                ', so not resized.', fingerprint);
    return;
  }

  const total     = Math.ceil((best.minutes + GO_HOME_BUFFER_MIN) / GO_HOME_ROUND_MIN) * GO_HOME_ROUND_MIN;
  const newEnd    = new Date(departAt.getTime() + total * 60 * 1000);
  const modeLabel = best.mode === 'transit' ? 'by transit' : best.mode === 'walking' ? 'on foot' : 'by car';
  const note = 'from "' + (prev.summary || '(no title)') + '" (' + origin.label + ') to ' + destLabel +
               ' (' + dest.label + '), ~' + best.minutes + ' min ' + modeLabel + ' + ' +
               GO_HOME_BUFFER_MIN + ' min buffer. Updated ' +
               Utilities.formatDate(new Date(), CFG.tz, 'd MMM HH:mm') + '.';
  writeGoHome(goHome, newEnd, note, fingerprint);
  log('     ' + (CFG.dryRun ? '[dry run] would set ' : '✓  Set ') + total + ' min, arrives ' + fmtTime(newEnd));
}

// ─── Finding things ──────────────────────────────────────────────────────────

function isGoHome(event) {
  return isTimed(event) && (event.summary || '').trim().toLowerCase() === GO_HOME_TITLE;
}

// Go Home events on the primary calendar (the only calendar this script edits)
function listPrimaryGoHomes(timeMin, timeMax) {
  const res = Calendar.Events.list('primary', {
    timeMin: timeMin.toISOString(),
    timeMax: timeMax.toISOString(),
    singleEvents: true,
    orderBy: 'startTime',
    maxResults: 250,
    q: GO_HOME_TITLE,
  });
  return (res.items || []).filter(isGoHome);
}

function isDeclined(event) {
  return (event.attendees || []).some(a => a.self && a.responseStatus === 'declined');
}

function isSleepEvent(event) {
  return Boolean(CFG.sleepEventName) && (event.summary || '').toLowerCase() === CFG.sleepEventName;
}

// The event that began most recently before you leave, has a location (or is a flight) and ended
// at most 4 hours before you leave. It may still be running: leaving early counts. A Sleep event
// with a location counts like any other, so Go Home the morning after a sleepover starts from there,
// unless something else (say, brunch) began after it. A Sleep event with no location is skipped.
function findLastEventBefore(goHome, allEvents, flightArrival) {
  const leave = startMs(goHome);
  return allEvents
    .filter(e =>
      isTimed(e) && !isTravelBlock(e) && !isGoHome(e) && !isDeclined(e) &&
      (hasLocation(e) || flightArrival.has(e.start.dateTime)) &&
      startMs(e) < leave &&
      leave - Math.min(endMs(e), leave) <= GO_HOME_MAX_GAP_MS
    )
    .sort((a, b) => startMs(b) - startMs(a))[0] || null;
}

// The night an event belongs to: its date, except that before 04:00 counts as the night before
function nightKey(dateTime, timeZone) {
  const shifted = new Date(new Date(dateTime).getTime() - NIGHT_ROLLOVER_HOURS * 60 * 60 * 1000);
  return dayKey(shifted.toISOString(), timeZone);
}

// Map<night → raw location>, keyed on the night the Sleep event STARTS
// (Code.gs keys on the morning it ends, because it asks where you wake up).
function buildSleepTonightMap(allEvents) {
  const map = new Map();
  allEvents.forEach(e => {
    if (!isTimed(e) || !hasLocation(e) || !isSleepEvent(e)) return;
    map.set(nightKey(e.start.dateTime, e.start.timeZone), e.location.trim());
  });
  return map;
}

// Map<night → raw location> for multi-day hotel/trip all-day events, using the same events as
// buildOvernightMap in Code.gs. Events are drawn check-in day through checkout day, so
// checkout = end.date - 1. That one asks where you wake up (skips check-in day, includes checkout
// day); this asks where you sleep, so it includes check-in night and stops before checkout night.
function buildHotelTonightMap(allEvents) {
  const map = new Map();
  allEvents.forEach(e => {
    if (isTimed(e) || !hasLocation(e)) return;
    const from = Date.parse(e.start.date + 'T00:00:00Z');
    const to   = Date.parse(e.end.date + 'T00:00:00Z'); // end.date is exclusive in the Calendar API
    const days = (to - from) / DAY_MS;
    if (days < 2 && !looksLikeLodging(e)) return;       // same filter as buildOvernightMap
    const checkout = days < 2 ? to : to - DAY_MS;       // a one-day hotel event is one night
    for (let cur = from; cur < checkout; cur += DAY_MS) {
      map.set(new Date(cur).toISOString().slice(0, 10), e.location.trim());
    }
  });
  return map;
}

// ─── Writing ─────────────────────────────────────────────────────────────────

// Replaces the script's own note line in the description and keeps everything else you wrote.
function writeGoHome(goHome, newEnd, noteText, fingerprint) {
  const kept = (goHome.description || '')
    .split('\n')
    .filter(line => line.indexOf(GO_HOME_NOTE_PREFIX) !== 0)
    .join('\n')
    .trim();
  const patch = {
    description: (kept ? kept + '\n\n' : '') + GO_HOME_NOTE_PREFIX + ' ' + noteText,
    extendedProperties: { private: { [GO_HOME_FINGERPRINT]: fingerprint } },
  };
  if (newEnd) patch.end = { dateTime: newEnd.toISOString(), timeZone: goHome.start.timeZone };

  if (CFG.dryRun) {
    log('     [dry run] would write: ' + noteText);
    return;
  }
  Calendar.Events.patch(patch, 'primary', goHome.id);
  if (!newEnd) log('     ' + noteText);
}
