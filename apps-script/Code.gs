/**
 * Calendar Travel Time
 *
 * Adds a "Travel time" block before every calendar event that has a location,
 * using Google Maps for the route (transit or walking, whichever is shorter).
 * Transit blocks list the route leg by leg in their description.
 *
 * Personal values (home address, Maps key, ...) live in Script Properties, never in this file.
 * Setup instructions: see README.md at the root of the repository.
 */

// ─── Constants ───────────────────────────────────────────────────────────────

const TRAVEL_TAG         = '[travel-auto]';
const OVERNIGHT_TAG      = '[overnight]';
const LOOKAHEAD_DAYS     = 14;
const DAY_MS             = 24 * 60 * 60 * 1000;
const MAX_ORIGIN_GAP_MS  = 12 * 60 * 60 * 1000;
const AIRPORT_BUFFER_MS  = 2 * 60 * 60 * 1000; // check-in + security
const MAX_WALK_MINUTES   = 120;     // a longer "walk" is not a real option
const MAX_TRAVEL_MINUTES = 8 * 60;  // anything longer means the origin is wrong (e.g. another country)
const AWAY_DISTANCE_KM   = 150;     // a first event further than this from home is not a trip from home
const UNKNOWN_ORIGIN     = 'unknown (away from home, no place to stay listed)';
// A one-day all-day event only counts as a place you stayed if it looks like lodging
const LODGING_WORDS      = /\b(hotel|hostel|inn|airbnb|apartments?|hilton|marriott|hyatt|sheraton|novotel|ibis|travelodge|westin|intercontinental|ritz|four seasons|mandarin oriental|peninsula|shangri-la|conrad|kempinski|accor|motel|guesthouse)\b/i;
const MODE_ICONS         = { transit: '🚇', walking: '🚶', driving: '🚗' };
const DEFAULT_MAP_BOUNDS = '51.28,-0.51|51.69,0.30'; // London
const BOUNDS_FORMAT      = /^-?\d+(\.\d+)?,-?\d+(\.\d+)?\|-?\d+(\.\d+)?,-?\d+(\.\d+)?$/;
const GEOCODE_URL        = 'https://maps.googleapis.com/maps/api/geocode/json?';
const REFRESH_DAYS       = 2; // today's and tomorrow's blocks are re-routed every run (strikes, closures)

// Routes API (the replacement for the legacy Distance Matrix API)
const ROUTES_URL         = 'https://routes.googleapis.com/directions/v2:computeRoutes';
const ROUTES_MODES       = { transit: 'TRANSIT', walking: 'WALK', driving: 'DRIVE' };
const ROUTES_FIELD_MASK  = 'routes.duration,routes.legs.steps.travelMode,routes.legs.steps.staticDuration,routes.legs.steps.transitDetails';
const BUS_TYPES          = ['BUS', 'INTERCITY_BUS', 'TROLLEYBUS', 'SHARE_TAXI'];
const VEHICLE_ICONS      = {
  SUBWAY: '🚇', METRO_RAIL: '🚇',
  BUS: '🚌', INTERCITY_BUS: '🚌', TROLLEYBUS: '🚌', SHARE_TAXI: '🚌',
  RAIL: '🚆', HEAVY_RAIL: '🚆', COMMUTER_TRAIN: '🚆', HIGH_SPEED_TRAIN: '🚆', LONG_DISTANCE_TRAIN: '🚆',
  TRAM: '🚊', LIGHT_RAIL: '🚊', MONORAIL: '🚊',
  FERRY: '⛴️', CABLE_CAR: '🚡', GONDOLA_LIFT: '🚡', FUNICULAR: '🚡',
};

let CFG = null; // filled in by loadConfig() at the start of every run

// ─── Entry points ────────────────────────────────────────────────────────────

/** Run this (manually or from the daily trigger). */
function main() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) {
    log('Another run is already in progress, exiting.');
    return;
  }
  try {
    run();
  } finally {
    lock.releaseLock();
  }
}

/** Run once to create the daily trigger (replaces any existing one). */
function installTrigger() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'main')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('main').timeBased().everyDays(1).atHour(7).create();
  log('Daily trigger installed: runs between 07:00 and 08:00 in the script time zone.');
}

/** Run to check your Script Properties without printing any values. */
function checkSetup() {
  const props = PropertiesService.getScriptProperties();
  ['HOME_ADDRESS', 'GOOGLE_MAPS_API_KEY', 'SLEEP_EVENT_NAME', 'MAP_BOUNDS', 'DRY_RUN'].forEach(k => {
    log(k + ': ' + (props.getProperty(k) === null ? 'not set' : 'set'));
  });
  log('Script time zone: ' + Session.getScriptTimeZone());
  CFG = loadConfig();
  log('Config OK.');
}

// ─── Config ──────────────────────────────────────────────────────────────────

function loadConfig() {
  const props     = PropertiesService.getScriptProperties();
  const boundsRaw = props.getProperty('MAP_BOUNDS');
  let bounds      = (boundsRaw === null ? DEFAULT_MAP_BOUNDS : boundsRaw).trim();
  if (bounds.toLowerCase() === 'none') bounds = ''; // Script Properties cannot hold an empty value

  const cfg = {
    homeAddress:    (props.getProperty('HOME_ADDRESS') || '').trim(),
    mapsApiKey:     (props.getProperty('GOOGLE_MAPS_API_KEY') || '').trim(),
    sleepEventName: (props.getProperty('SLEEP_EVENT_NAME') || '').trim().toLowerCase(),
    mapBounds:      bounds,
    dryRun:         (props.getProperty('DRY_RUN') || '').trim().toLowerCase() === 'true',
    tz:             Session.getScriptTimeZone(),
  };
  if (!cfg.homeAddress) throw new Error('Missing HOME_ADDRESS in Script Properties');
  if (!cfg.mapsApiKey)  throw new Error('Missing GOOGLE_MAPS_API_KEY in Script Properties');
  if (cfg.mapBounds && !BOUNDS_FORMAT.test(cfg.mapBounds)) {
    throw new Error('MAP_BOUNDS must look like "51.28,-0.51|51.69,0.30" (south,west|north,east), or "none"');
  }
  return cfg;
}

function log(message) {
  console.log(message);
}

// ─── Which day does an event belong to? ──────────────────────────────────────

// Used to decide the "first event of the day" (which departs from home or from an overnight place)
// and to look up sleep-event and hotel overrides by date.
// Judged in the event's own time zone when the API provides one, otherwise the script time zone.
function dayKey(dateTime, timeZone) {
  return Utilities.formatDate(new Date(dateTime), timeZone || CFG.tz, 'yyyy-MM-dd');
}

// ─── Maps helpers ────────────────────────────────────────────────────────────

function buildQuery(params) {
  return Object.keys(params)
    .map(k => encodeURIComponent(k) + '=' + encodeURIComponent(params[k]))
    .join('&');
}

function fetchJson(url) {
  try {
    return JSON.parse(UrlFetchApp.fetch(url, { muteHttpExceptions: true }).getContentText());
  } catch (e) {
    return null;
  }
}

function geocodeUrl(address, unbiased) {
  const params = { address: address, key: CFG.mapsApiKey };
  if (CFG.mapBounds && !unbiased) params.bounds = CFG.mapBounds; // biases (does not restrict) results
  return GEOCODE_URL + buildQuery(params);
}

// Geocode every distinct location up front so ambiguous names resolve consistently.
// Locations in `unbiased` (events set in another time zone) skip the home-area bias, so that
// "Tung Po" on a Hong Kong-time event is not matched to somewhere in London.
// Returns Map<raw location → { routing, label, lat, lng }>.
function geocodeAll(rawLocations, unbiased) {
  unbiased = unbiased || new Set();
  const cleaned   = rawLocations.map(loc => loc.replace(/\s*\(.*?\)\s*/g, '').trim()); // strip "(LT12)" etc.
  const responses = UrlFetchApp.fetchAll(
    cleaned.map((c, i) => ({ url: geocodeUrl(c, Boolean(unbiased && unbiased.has(rawLocations[i]))), muteHttpExceptions: true }))
  );
  const cache = new Map();
  rawLocations.forEach((loc, i) => {
    let result = null;
    try {
      const data = JSON.parse(responses[i].getContentText());
      if (data.status === 'OK' && data.results && data.results.length) {
        const r   = data.results[0];
        const pos = (r.geometry && r.geometry.location) || {};
        result = { address: r.formatted_address, placeId: r.place_id, lat: pos.lat, lng: pos.lng };
      }
    } catch (e) { /* fall through to the plain-text fallback */ }

    if (result) {
      log('    "' + loc + '" → "' + result.address + '"');
      cache.set(loc, { routing: 'place_id:' + result.placeId, label: result.address, lat: result.lat, lng: result.lng });
    } else {
      cache.set(loc, { routing: cleaned[i], label: cleaned[i] });
    }
  });
  return cache;
}

// Straight-line distance in km between two geocoded places, or null if either has no coordinates
function distanceKm(a, b) {
  if (!a || !b || typeof a.lat !== 'number' || typeof b.lat !== 'number') return null;
  const rad  = x => x * Math.PI / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h    = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

// Routing strings are "place_id:XYZ" (geocoded) or a plain address (geocoding fallback)
function toWaypoint(routing) {
  return routing.indexOf('place_id:') === 0
    ? { placeId: routing.slice('place_id:'.length) }
    : { address: routing };
}

// "1234s" → 1234
function parseSeconds(duration) {
  return parseFloat(String(duration || '0').replace(/s$/, '')) || 0;
}

function fmtClock(iso, timeZone) {
  return Utilities.formatDate(new Date(iso), timeZone || CFG.tz, 'HH:mm');
}

// When you must set off: the first transit departure minus the walk to its stop
function transitLeaveTime(steps) {
  let first = -1;
  for (let i = 0; i < steps.length; i++) {
    if (steps[i].travelMode === 'TRANSIT') { first = i; break; }
  }
  const td        = first === -1 ? null : steps[first].transitDetails;
  const departure = td && td.stopDetails && td.stopDetails.departureTime;
  if (!departure) return null;
  let walkSeconds = 0;
  for (let i = 0; i < first; i++) walkSeconds += parseSeconds(steps[i].staticDuration);
  return new Date(new Date(departure).getTime() - walkSeconds * 1000);
}

function transitLineLabel(line) {
  line = line || {};
  const type = line.vehicle && line.vehicle.type;
  if (BUS_TYPES.indexOf(type) !== -1) return ('Bus ' + (line.nameShort || line.name || '')).trim();
  const name = line.name || line.nameShort || (line.vehicle && line.vehicle.name && line.vehicle.name.text) || 'Transit';
  return type === 'SUBWAY' && !/\bline\b/i.test(name) ? name + ' line' : name;
}

// One line per leg, e.g.
//   🚶 6 min walk to Euston
//   🚇 Northern line towards Morden · 14:38 Euston → 14:49 Bank (4 stops)
//   🚶 3 min walk to venue
// Consecutive walking steps (turn-by-turn) are merged into one walk.
function formatTransitLines(steps, timeZone) {
  const lines = [];
  let walkSeconds = 0;
  const flushWalk = target => {
    const minutes = Math.ceil(walkSeconds / 60);
    if (minutes > 0) lines.push('🚶 ' + minutes + ' min walk to ' + target);
    walkSeconds = 0;
  };
  steps.forEach(st => {
    if (st.travelMode !== 'TRANSIT' || !st.transitDetails) {
      walkSeconds += parseSeconds(st.staticDuration);
      return;
    }
    const td    = st.transitDetails;
    const stops = td.stopDetails || {};
    const from  = (stops.departureStop && stops.departureStop.name) || '?';
    const to    = (stops.arrivalStop && stops.arrivalStop.name) || '?';
    flushWalk(from);
    const type    = td.transitLine && td.transitLine.vehicle && td.transitLine.vehicle.type;
    const icon    = VEHICLE_ICONS[type] || '🚉';
    const towards = td.headsign ? ' towards ' + td.headsign : '';
    const depTime = stops.departureTime ? fmtClock(stops.departureTime, timeZone) + ' ' : '';
    const arrTime = stops.arrivalTime ? fmtClock(stops.arrivalTime, timeZone) + ' ' : '';
    const count   = td.stopCount ? ' (' + td.stopCount + ' stop' + (td.stopCount === 1 ? '' : 's') + ')' : '';
    lines.push(icon + ' ' + transitLineLabel(td.transitLine) + towards + ' · ' +
               depTime + from + ' → ' + arrTime + to + count);
  });
  flushWalk('venue');
  return lines;
}

// Returns { minutes, routeLines }. routeLines is the leg-by-leg text for transit, [] otherwise.
// Pass arrivalDate to plan "arrive by", or departDate (with arrivalDate null) to plan "leave at".
// For "arrive by" transit, minutes run from the time the route says to set off until arrivalDate, so
// the block starts when you actually need to leave (including any wait at the far end).
function getRoute(origin, destination, mode, arrivalDate, timeZone, departDate) {
  const body = { origin: toWaypoint(origin), destination: toWaypoint(destination), travelMode: ROUTES_MODES[mode] };
  if (mode === 'transit' && arrivalDate) body.arrivalTime = arrivalDate.toISOString();
  else if (mode === 'transit' && departDate) body.departureTime = departDate.toISOString();

  let data = null;
  try {
    data = JSON.parse(UrlFetchApp.fetch(ROUTES_URL, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'X-Goog-Api-Key': CFG.mapsApiKey, 'X-Goog-FieldMask': ROUTES_FIELD_MASK },
      payload: JSON.stringify(body),
      muteHttpExceptions: true,
    }).getContentText());
  } catch (e) { /* handled below */ }
  if (!data) throw new Error('Maps request failed');
  if (data.error) throw new Error('Routes API: ' + (data.error.message || data.error.status));

  const route = data.routes && data.routes[0];
  if (!route || !route.duration) throw new Error('Routes API: no route found');
  const durationMinutes = Math.ceil(parseSeconds(route.duration) / 60);
  if (mode !== 'transit') return { minutes: durationMinutes, routeLines: [] };

  const steps   = (route.legs && route.legs[0] && route.legs[0].steps) || [];
  const leaveAt = transitLeaveTime(steps);
  // never shorter than the ride itself (guards against odd timestamps)
  const minutes = leaveAt && arrivalDate
    ? Math.max(durationMinutes, Math.ceil((arrivalDate.getTime() - leaveAt.getTime()) / 60000))
    : durationMinutes;
  return { minutes: minutes, routeLines: formatTransitLines(steps, timeZone) };
}

function tryRoute(origin, destination, mode, arrivalDate, timeZone, departDate) {
  try {
    return getRoute(origin, destination, mode, arrivalDate, timeZone, departDate);
  } catch (e) {
    return null;
  }
}

function getBestTravel(origin, destination, arrivalDate, timeZone, departDate) {
  const transit    = tryRoute(origin, destination, 'transit', arrivalDate, timeZone, departDate);
  const walkingRaw = tryRoute(origin, destination, 'walking', null, timeZone);
  const walking    = walkingRaw && walkingRaw.minutes <= MAX_WALK_MINUTES ? walkingRaw : null;

  let best;
  if (!transit && !walking) {
    best = getRoute(origin, destination, 'driving', null, timeZone);
    best.mode = 'driving';
  } else if (walking && (!transit || walking.minutes <= transit.minutes)) {
    best = walking;
    best.mode = 'walking';
  } else {
    best = transit;
    best.mode = 'transit';
  }
  // Maps will happily return a 144-day walk from London to Shanghai; treat that as "no route"
  if (best.minutes > MAX_TRAVEL_MINUTES) {
    throw new Error('no sensible route (best option is ' + best.minutes + ' min ' + best.mode +
                    '), so the origin is probably wrong');
  }
  return best;
}

// Route text (transit only) on top, then the machine-readable line both versions parse
function buildDescription(routeLines, originAddress, destAddress, minutes, modeLabel) {
  const summary = 'Auto-generated. From: ' + originAddress + ' | To: ' + destAddress +
                  ' | ~' + minutes + ' min ' + modeLabel + ' ' + TRAVEL_TAG;
  return routeLines.length ? routeLines.join('\n') + '\n\n' + summary : summary;
}

function isFlight(event) {
  return /\bflight\b/i.test((event && event.summary) || '');
}

function isAirportDestination(eventSummary, resolvedAddress) {
  const s = (eventSummary || '').toLowerCase();
  const a = (resolvedAddress || '').toLowerCase();
  return s.indexOf('flight') !== -1 || s.indexOf('airport') !== -1 || a.indexOf('airport') !== -1;
}

// ─── Calendar helpers ────────────────────────────────────────────────────────

function isTimed(event)       { return Boolean(event.start && event.start.dateTime); }
function isTravelBlock(event) { return (event.description || '').indexOf(TRAVEL_TAG) !== -1; }
function hasLocation(event)   { return Boolean(event.location && event.location.trim()); }
function endMs(event)         { return new Date(event.end.dateTime).getTime(); }
function startMs(event)       { return new Date(event.start.dateTime).getTime(); }
function fmtTime(date)        { return Utilities.formatDate(date, CFG.tz, 'HH:mm'); }

function parseTravelBlockAddresses(description) {
  const match = (description || '').match(/From: (.+?) \| To: (.+?) \| ~/);
  return match ? { origin: match[1], destination: match[2] } : null;
}

// "... to Cork (ORK)"              → "ORK airport"
// "Flight to Hong Kong (HO 1291)"  → "Hong Kong airport" (Gmail-imported flights: the brackets hold
//                                     the flight number, and the location is the DEPARTURE airport)
function extractFlightArrivalQuery(summary) {
  if (!summary) return null;
  const iata = summary.match(/(?:→|to)\s+[^(→\n]+?\s*\(([A-Z]{3}(?:-\w+)?)\)\s*$/i);
  if (iata) return iata[1].trim() + ' airport';
  const city = summary.match(/\bflight to\s+([^(]+?)\s*(?:\([^)]*\))?\s*$/i);
  return city ? city[1].trim() + ' airport' : null;
}

// Map<event.start.dateTime → arrival query> for events whose title names a flight destination
function buildFlightArrivalMap(allEvents) {
  const map = new Map();
  allEvents.forEach(e => {
    if (!isTimed(e) || isTravelBlock(e)) return;
    const q = extractFlightArrivalQuery(e.summary);
    if (q) map.set(e.start.dateTime, q);
  });
  return map;
}

// Map<day → raw location> keyed on the day the Sleep event ENDS
function buildSleepOverrideMap(allEvents) {
  const map = new Map();
  if (!CFG.sleepEventName) return map;
  allEvents.forEach(e => {
    if (!isTimed(e) || !hasLocation(e)) return;
    if ((e.summary || '').toLowerCase() !== CFG.sleepEventName) return;
    map.set(dayKey(e.end.dateTime, e.end.timeZone), e.location.trim());
  });
  return map;
}

function looksLikeLodging(event) {
  const text = (event.summary || '') + ' ' + (event.location || '') + ' ' + (event.description || '');
  return text.indexOf(OVERNIGHT_TAG) !== -1 || LODGING_WORDS.test(text);
}

// Map<day → raw location> across multi-day all-day events (hotels, trips). Pure UTC date arithmetic,
// so it does not depend on any time zone.
function buildOvernightMap(allEvents) {
  const map = new Map();
  allEvents.forEach(e => {
    if (isTimed(e) || !hasLocation(e)) return;
    const from = Date.parse(e.start.date + 'T00:00:00Z');
    const to   = Date.parse(e.end.date + 'T00:00:00Z'); // end.date is exclusive in the Calendar API
    const days = (to - from) / DAY_MS;
    // A one-day all-day event (birthday, wedding) is not a stay, unless it looks like a hotel booking
    if (days < 2 && !looksLikeLodging(e)) return;
    // The event is drawn check-in day through checkout day, so checkout = end.date - 1.
    // A one-day hotel event (drawn on the check-in day only) means one night: checkout = end.date.
    // Skip the check-in day; include the checkout day (still at the hotel that morning).
    const checkout = days < 2 ? to : to - DAY_MS;
    for (let cur = from + DAY_MS; cur <= checkout; cur += DAY_MS) {
      map.set(new Date(cur).toISOString().slice(0, 10), e.location.trim());
    }
  });
  return map;
}

function fetchAllEvents(timeMin, timeMax) {
  const calendars = Calendar.CalendarList.list({ minAccessRole: 'reader' }).items || [];
  log('  Found ' + calendars.length + ' calendar(s).');

  const all = [];
  calendars.forEach(cal => {
    try {
      const res = Calendar.Events.list(cal.id, {
        timeMin: timeMin.toISOString(),
        timeMax: timeMax.toISOString(),
        singleEvents: true,
        orderBy: 'startTime',
        maxResults: 250,
      });
      (res.items || []).forEach(e => all.push(e));
    } catch (e) { /* skip calendars we cannot read */ }
  });

  return all.sort((a, b) => {
    const aT = (a.start && (a.start.dateTime || a.start.date)) || '';
    const bT = (b.start && (b.start.dateTime || b.start.date)) || '';
    return aT.localeCompare(bT);
  });
}

// Deletes a travel block (or logs what it would do in a dry run). Returns false if the delete failed.
function removeTravelBlock(block, destLabel, reason) {
  if (CFG.dryRun) {
    log('  🔄 [dry run] "' + destLabel + '" — would delete travel block (' + reason + ')');
    return true;
  }
  try {
    Calendar.Events.remove('primary', block.id);
    log('  🔄 "' + destLabel + '" — ' + reason);
    return true;
  } catch (e) {
    log('  ✗  Could not delete old travel block for "' + destLabel + '": ' + e.message);
    return false;
  }
}

// A visible "where are you staying?" block, tagged like a travel block so the next run replaces it
// with a real one once a place to stay is in the calendar.
function insertAwayFlag(dest, destAddress, arrival) {
  if (CFG.dryRun) {
    log('     [dry run] would add a "where are you staying?" flag: away from home, no place to stay listed');
    return;
  }
  const flagStart = new Date(arrival.getTime() - 30 * 60 * 1000);
  Calendar.Events.insert({
    summary: '⚠️ Travel time: where are you staying?',
    description: 'Auto-generated. From: ' + UNKNOWN_ORIGIN + ' | To: ' + destAddress + ' | ~? min. ' +
                 'This event is far from home and nothing in your calendar says where you are staying, ' +
                 'so no travel time was worked out. Add an all-day event spanning your stay, with the ' +
                 'hotel or address as its location, and the next run replaces this with real travel time. ' +
                 TRAVEL_TAG,
    start: { dateTime: flagStart.toISOString(), timeZone: dest.start.timeZone },
    end:   { dateTime: arrival.toISOString(),   timeZone: dest.start.timeZone },
    colorId: '8',
  }, 'primary');
  log('     ⚠️  Away from home with no place to stay listed: added a "where are you staying?" flag');
}

// ─── Main ────────────────────────────────────────────────────────────────────

function run() {
  CFG = loadConfig();
  const tz = CFG.tz;

  const todayKey     = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
  const startOfToday = Utilities.parseDate(todayKey, tz, 'yyyy-MM-dd');
  const future       = new Date(startOfToday.getTime() + (LOOKAHEAD_DAYS + 1) * DAY_MS);
  const now          = new Date();
  const refreshDays  = new Set();
  for (let i = 0; i < REFRESH_DAYS; i++) {
    // midday avoids DST edges when stepping whole days
    refreshDays.add(Utilities.formatDate(new Date(startOfToday.getTime() + i * DAY_MS + 12 * 3600000), tz, 'yyyy-MM-dd'));
  }


  log((CFG.dryRun ? '[DRY RUN] ' : '') + 'Fetching events ' + todayKey + ' → ' +
      Utilities.formatDate(future, tz, 'yyyy-MM-dd') + '…');

  const allEvents = fetchAllEvents(startOfToday, future);
  log('  Found ' + allEvents.length + ' event(s) total.');

  const sleepOverrideMap = buildSleepOverrideMap(allEvents);
  const overnightMap     = buildOvernightMap(allEvents);
  const flightArrivalMap = buildFlightArrivalMap(allEvents);

  const rawLocations = new Set([CFG.homeAddress]);
  allEvents
    .filter(e => isTimed(e) && !isTravelBlock(e) && hasLocation(e))
    .forEach(e => rawLocations.add(e.location.trim()));
  sleepOverrideMap.forEach(v => rawLocations.add(v));
  overnightMap.forEach(v => rawLocations.add(v));
  flightArrivalMap.forEach(v => rawLocations.add(v));

  // Locations of events set in another time zone are looked up without the home-area bias
  const unbiased = new Set();
  allEvents
    .filter(e => isTimed(e) && !isTravelBlock(e) && hasLocation(e) &&
                 e.start.timeZone && e.start.timeZone !== tz)
    .forEach(e => unbiased.add(e.location.trim()));

  log('  Geocoding ' + rawLocations.size + ' location(s)…');
  const locationCache = geocodeAll(Array.from(rawLocations), unbiased);
  const homeResolved  = locationCache.get(CFG.homeAddress);

  // Existing travel blocks keyed by end time (UTC ms), for idempotency and update detection
  const travelBlockMap = new Map();
  allEvents
    .filter(e => isTimed(e) && isTravelBlock(e))
    .forEach(e => travelBlockMap.set(new Date(e.end.dateTime).getTime(), e));

  // "Go Home" events are handled by GoHome.gs on its own trigger, never here
  const destinations = allEvents.filter(e => isTimed(e) && !isTravelBlock(e) && hasLocation(e) && !isGoHome(e));
  if (destinations.length === 0) {
    log('No qualifying events found (events lack a location).');
    return;
  }
  log('Processing ' + destinations.length + ' destination event(s):');

  for (const dest of destinations) {
    const destStart    = new Date(dest.start.dateTime);
    const destLabel    = dest.summary || '(no title)';
    const rawDest      = dest.location.trim();
    const destResolved = locationCache.get(rawDest) || { routing: rawDest, label: rawDest };
    const destRouting  = destResolved.routing;
    const destAddress  = destResolved.label;
    const destDay      = dayKey(dest.start.dateTime, dest.start.timeZone);

    // Airports need a 2-hour buffer for check-in and security
    const isAirport        = isAirportDestination(destLabel, destAddress);
    const effectiveArrival = isAirport ? new Date(destStart.getTime() - AIRPORT_BUFFER_MS) : destStart;

    // Existing travel block? Keyed by UTC ms so time zone strings cannot cause mismatches.
    const existingBlock = travelBlockMap.get(effectiveArrival.getTime())
                       || travelBlockMap.get(destStart.getTime())
                       || null;

    // The most recent event with a location that ended within MAX_ORIGIN_GAP_MS, across day boundaries
    const latest = allEvents
      .filter(e =>
        isTimed(e) && !isTravelBlock(e) && hasLocation(e) &&
        e.start.dateTime !== dest.start.dateTime &&
        endMs(e) <= startMs(dest) &&
        startMs(dest) - endMs(e) <= MAX_ORIGIN_GAP_MS
      )
      .sort((a, b) => endMs(b) - endMs(a))[0] || null;
    const cameByFlight = Boolean(latest && isFlight(latest));

    // A flight soon after landing is a connection: you never leave the airport
    if (cameByFlight && isFlight(dest)) {
      log('  ✈️  "' + destLabel + '" — connection after "' + (latest.summary || '(no title)') +
          '", no travel block needed');
      if (existingBlock) removeTravelBlock(existingBlock, destLabel, 'removing travel block for a connection');
      continue;
    }

    // Just landed: the trip starts at the arrival airport. Without one we would route from the
    // departure airport (the event's location), so skip rather than guess.
    const arrivalQuery = cameByFlight ? flightArrivalMap.get(latest.start.dateTime) : null;
    if (cameByFlight && !arrivalQuery) {
      log('  ⚠️  "' + destLabel + '" — follows "' + (latest.summary || '(no title)') +
          '" but its arrival airport is unknown, skipping');
      continue;
    }

    // The first event of the day (that has a location) departs from home or an overnight place,
    // unless you have just landed (an overnight flight ends on a different day than it starts)
    const isFirstOfDay = !cameByFlight && !allEvents.some(e =>
      isTimed(e) && !isTravelBlock(e) && hasLocation(e) &&
      e.start.dateTime !== dest.start.dateTime &&
      dayKey(e.start.dateTime, e.start.timeZone) === destDay &&
      startMs(e) < startMs(dest)
    );

    const preceding = isFirstOfDay ? null : latest;

    const rawOrigin = isFirstOfDay
      ? (sleepOverrideMap.get(destDay) || overnightMap.get(destDay) || CFG.homeAddress)
      : (arrivalQuery ||
         (preceding && flightArrivalMap.get(preceding.start.dateTime)) ||
         (preceding && preceding.location.trim()) ||
         CFG.homeAddress);

    // Starting from home for an event far from home: you are probably away, and nothing says where
    // you are staying. If the event is set in another time zone, or no sensible route from home
    // exists, put a flag in the calendar instead of guessing a starting point. (A day trip in the
    // same time zone, such as London to Birmingham, still gets a normal block from home.)
    const kmFromHome = rawOrigin === CFG.homeAddress ? distanceKm(homeResolved, destResolved) : null;
    const farAway    = kmFromHome !== null && kmFromHome > AWAY_DISTANCE_KM;
    const awayNoBase = farAway && Boolean(dest.start.timeZone) && dest.start.timeZone !== tz;

    const originResolved = locationCache.get(rawOrigin) || { routing: rawOrigin, label: rawOrigin };
    const originRouting  = originResolved.routing;
    const originAddress  = awayNoBase ? UNKNOWN_ORIGIN : originResolved.label;
    const originLabel    = awayNoBase ? 'Unknown (' + Math.round(kmFromHome) + ' km from home)'
      : isFirstOfDay && rawOrigin !== CFG.homeAddress ? 'Overnight'
      : rawOrigin === CFG.homeAddress ? 'Home' : ((preceding && preceding.summary) || originAddress);

    // Blocks for today and tomorrow are re-routed every run, so strikes and closures show up.
    // Later blocks are only rebuilt if their addresses change. "Where are you staying?" flags have
    // no route to re-check.
    const inRefreshWindow = refreshDays.has(destDay) && effectiveArrival > now;
    let blockCurrent = false; // existing block already has the right addresses and end time
    if (existingBlock) {
      const stored            = parseTravelBlockAddresses(existingBlock.description);
      const blockEndsAtNewKey = new Date(existingBlock.end.dateTime).getTime() === effectiveArrival.getTime();
      const sameOrigin = stored && (stored.origin === originAddress || (farAway && stored.origin === UNKNOWN_ORIGIN));
      blockCurrent = Boolean(blockEndsAtNewKey && sameOrigin && stored.destination === destAddress);
      const isFlag = Boolean(stored && stored.origin === UNKNOWN_ORIGIN);
      if (blockCurrent && (!inRefreshWindow || isFlag)) {
        log('  ✓  "' + destLabel + '" — travel block up to date, skipping');
        continue;
      }
    }

    // Swap the existing block (if it is out of date) for a "where are you staying?" flag
    const flagInstead = () => {
      if (existingBlock && blockCurrent) {
        log('     Keeping the existing travel block');
        return;
      }
      if (existingBlock && !removeTravelBlock(existingBlock, destLabel, 'address changed, replacing travel block')) return;
      insertAwayFlag(dest, destAddress, effectiveArrival);
    };

    try {
      log('  📍 "' + destLabel + '" at ' + fmtTime(destStart) + (blockCurrent ? ' (re-checking route)' : ''));
      log('     Origin: ' + originLabel);

      if (awayNoBase) {
        flagInstead();
        continue;
      }

      let best;
      try {
        best = getBestTravel(originRouting, destRouting, effectiveArrival, dest.start.timeZone);
      } catch (e) {
        if (!farAway) throw e;
        log('     No sensible route from home (' + e.message + ')');
        flagInstead();
        continue;
      }
      const travelMinutes = best.minutes;
      const mode          = best.mode;

      if (travelMinutes <= 0) {
        log('     ⏭  Skipped — same location as origin');
        if (existingBlock && !blockCurrent) removeTravelBlock(existingBlock, destLabel, 'address changed, removing travel block');
        continue;
      }

      const travelStart = new Date(effectiveArrival.getTime() - travelMinutes * 60 * 1000);
      const modeLabel   = mode === 'transit' ? 'by transit' : mode === 'walking' ? 'on foot' : 'by car';

      if (preceding && travelStart < new Date(preceding.end.dateTime)) {
        log('     ⚠️  Travel block overlaps with "' + (preceding.summary || '(no title)') + '"');
      }

      const resource = {
        summary: MODE_ICONS[mode] + ' Travel time',
        description: buildDescription(best.routeLines, originAddress, destAddress, travelMinutes, modeLabel),
        start: { dateTime: travelStart.toISOString(),      timeZone: dest.start.timeZone },
        end:   { dateTime: effectiveArrival.toISOString(), timeZone: dest.start.timeZone },
        colorId: '8',
      };
      if (best.routeLines.length) log('     ' + best.routeLines.join('\n     '));

      if (existingBlock) {
        const unchanged = blockCurrent &&
          new Date(existingBlock.start.dateTime).getTime() === travelStart.getTime() &&
          existingBlock.summary === resource.summary &&
          existingBlock.description === resource.description;
        if (unchanged) {
          log('     ✓  Route unchanged, nothing to update');
          continue;
        }
        if (CFG.dryRun) {
          log('     [dry run] would update to ' + travelMinutes + '-min block ' + modeLabel +
              ' (leaves ' + fmtTime(travelStart) + ')');
          continue;
        }
        Calendar.Events.patch(resource, 'primary', existingBlock.id);
        log('     🔄 Updated to ' + travelMinutes + '-min block ' + modeLabel + ' (leaves ' + fmtTime(travelStart) + ')');
        continue;
      }

      if (CFG.dryRun) {
        log('     [dry run] would create ' + travelMinutes + '-min block ' + modeLabel +
            ' (leaves ' + fmtTime(travelStart) + ')');
        continue;
      }

      Calendar.Events.insert(resource, 'primary');
      log('     ✓  Created ' + travelMinutes + '-min block ' + modeLabel + ' (leaves ' + fmtTime(travelStart) + ')');
    } catch (err) {
      log('     ✗  Failed for "' + destLabel + '": ' + err.message);
      // A block for the old addresses is wrong now; one that was only being re-checked is kept
      if (existingBlock && !blockCurrent) {
        removeTravelBlock(existingBlock, destLabel, 'address changed and no new route, removing travel block');
      } else if (existingBlock) {
        log('     Keeping the existing travel block');
      }
    }
  }

  log('Done.');
}
