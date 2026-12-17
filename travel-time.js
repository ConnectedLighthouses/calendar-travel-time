'use strict';

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const fs = require('fs');
const readline = require('readline');
const https = require('https');
const { google } = require('googleapis');

// ─── Config ──────────────────────────────────────────────────────────────────

const HOME_ADDRESS      = process.env.HOME_ADDRESS;
const MAPS_API_KEY      = process.env.GOOGLE_MAPS_API_KEY;
const CREDENTIALS_PATH  = path.join(__dirname, 'credentials.json');
const TOKEN_PATH        = path.join(__dirname, 'token.json');
const SCOPES            = ['https://www.googleapis.com/auth/calendar'];
const TRAVEL_TAG        = '[travel-auto]';
const OVERNIGHT_TAG     = '[overnight]';
const SLEEP_EVENT_NAME  = (process.env.SLEEP_EVENT_NAME ?? '').toLowerCase();
const LOOKAHEAD_DAYS    = 14;
const MAX_ORIGIN_GAP_MS = 12 * 60 * 60 * 1000;
const MODE_ICONS        = { transit: '🚇', walking: '🚶', driving: '🚗' };
const REFRESH_DAYS      = 2; // today's and tomorrow's blocks are re-routed every run (strikes, closures)

// Routes API (the replacement for the legacy Distance Matrix API)
const ROUTES_URL        = 'https://routes.googleapis.com/directions/v2:computeRoutes';
const ROUTES_MODES      = { transit: 'TRANSIT', walking: 'WALK', driving: 'DRIVE' };
const ROUTES_FIELD_MASK = 'routes.duration,routes.legs.steps.travelMode,routes.legs.steps.staticDuration,routes.legs.steps.transitDetails';
const BUS_TYPES         = ['BUS', 'INTERCITY_BUS', 'TROLLEYBUS', 'SHARE_TAXI'];
const VEHICLE_ICONS     = {
  SUBWAY: '🚇', METRO_RAIL: '🚇',
  BUS: '🚌', INTERCITY_BUS: '🚌', TROLLEYBUS: '🚌', SHARE_TAXI: '🚌',
  RAIL: '🚆', HEAVY_RAIL: '🚆', COMMUTER_TRAIN: '🚆', HIGH_SPEED_TRAIN: '🚆', LONG_DISTANCE_TRAIN: '🚆',
  TRAM: '🚊', LIGHT_RAIL: '🚊', MONORAIL: '🚊',
  FERRY: '⛴️', CABLE_CAR: '🚡', GONDOLA_LIFT: '🚡', FUNICULAR: '🚡',
};
const HOME_TZ           = Intl.DateTimeFormat().resolvedOptions().timeZone;
const AWAY_DISTANCE_KM  = 150;     // a first event further than this from home is not a trip from home
const UNKNOWN_ORIGIN    = 'unknown (away from home, no place to stay listed)';
// A one-day all-day event only counts as a place you stayed if it looks like lodging
const LODGING_WORDS     = /\b(hotel|hostel|inn|airbnb|apartments?|hilton|marriott|hyatt|sheraton|novotel|ibis|travelodge|westin|intercontinental|ritz|four seasons|mandarin oriental|peninsula|shangri-la|conrad|kempinski|accor|motel|guesthouse)\b/i;

// Geocoding bias box "south,west|north,east". Unset → London; set to empty → no bias.
const DEFAULT_MAP_BOUNDS = '51.28,-0.51|51.69,0.30';
const MAP_BOUNDS         = (process.env.MAP_BOUNDS ?? DEFAULT_MAP_BOUNDS).trim();
const BOUNDS_FORMAT      = /^-?\d+(\.\d+)?,-?\d+(\.\d+)?\|-?\d+(\.\d+)?,-?\d+(\.\d+)?$/;

if (!HOME_ADDRESS) {
  console.error('✗  Missing HOME_ADDRESS in .env');
  process.exit(1);
}
if (!MAPS_API_KEY) {
  console.error('✗  Missing GOOGLE_MAPS_API_KEY in .env');
  process.exit(1);
}
if (MAP_BOUNDS && !BOUNDS_FORMAT.test(MAP_BOUNDS)) {
  console.error('✗  MAP_BOUNDS must look like "51.28,-0.51|51.69,0.30" (south,west|north,east)');
  process.exit(1);
}

// ─── OAuth2 ──────────────────────────────────────────────────────────────────

function loadCredentials() {
  if (!fs.existsSync(CREDENTIALS_PATH)) {
    console.error('✗  credentials.json not found. Download it from Google Cloud Console (OAuth 2.0 Desktop app).');
    process.exit(1);
  }
  const raw = JSON.parse(fs.readFileSync(CREDENTIALS_PATH));
  const { client_id, client_secret, redirect_uris } = raw.installed || raw.web;
  return new google.auth.OAuth2(client_id, client_secret, redirect_uris[0]);
}

async function authorize(auth) {
  if (fs.existsSync(TOKEN_PATH)) {
    auth.setCredentials(JSON.parse(fs.readFileSync(TOKEN_PATH)));
    return;
  }

  const authUrl = auth.generateAuthUrl({ access_type: 'offline', scope: SCOPES });
  console.log('\nFirst-run: open this URL in your browser and authorize access:\n');
  console.log(authUrl);
  console.log();

  const code = await prompt('Paste the authorization code here: ');
  const { tokens } = await auth.getToken(code.trim());
  auth.setCredentials(tokens);
  fs.writeFileSync(TOKEN_PATH, JSON.stringify(tokens, null, 2));
  console.log('✓  token.json saved — you won\'t need to do this again.\n');
}

function prompt(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => rl.question(question, ans => { rl.close(); resolve(ans); }));
}

// ─── Maps helpers ─────────────────────────────────────────────────────────────

function mapsGet(url) {
  return new Promise((resolve, reject) => {
    https.get(url, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); }
        catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

function geocodeLocation(address, unbiased = false) {
  const params = new URLSearchParams({ address, key: MAPS_API_KEY });
  if (MAP_BOUNDS && !unbiased) params.set('bounds', MAP_BOUNDS); // biases (not restricts) results
  return mapsGet(`https://maps.googleapis.com/maps/api/geocode/json?${params}`)
    .then(data => {
      if (data.status !== 'OK' || !data.results?.length) return null;
      const r = data.results[0];
      return { address: r.formatted_address, placeId: r.place_id, lat: r.geometry?.location?.lat, lng: r.geometry?.location?.lng };
    })
    .catch(() => null);
}

// Straight-line distance in km between two geocoded places, or null if either has no coordinates
function distanceKm(a, b) {
  if (typeof a?.lat !== 'number' || typeof b?.lat !== 'number') return null;
  const rad  = x => x * Math.PI / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h    = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

function mapsPost(url, body, headers) {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers },
    }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

// Routing strings are "place_id:XYZ" (geocoded) or a plain address (geocoding fallback)
function toWaypoint(routing) {
  return routing.startsWith('place_id:') ? { placeId: routing.slice('place_id:'.length) } : { address: routing };
}

// "1234s" → 1234
function parseSeconds(duration) {
  return parseFloat(String(duration ?? '0').replace(/s$/, '')) || 0;
}

function fmtClock(iso, timeZone) {
  return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone })
    .format(new Date(iso));
}

// When you must set off: the first transit departure minus the walk to its stop
function transitLeaveTime(steps) {
  const first = steps.findIndex(st => st.travelMode === 'TRANSIT');
  const departure = steps[first]?.transitDetails?.stopDetails?.departureTime;
  if (first === -1 || !departure) return null;
  const walkSeconds = steps.slice(0, first).reduce((sum, st) => sum + parseSeconds(st.staticDuration), 0);
  return new Date(new Date(departure).getTime() - walkSeconds * 1000);
}

function transitLineLabel(line) {
  const type = line?.vehicle?.type;
  if (BUS_TYPES.includes(type)) return `Bus ${line.nameShort || line.name || ''}`.trim();
  const name = line?.name || line?.nameShort || line?.vehicle?.name?.text || 'Transit';
  return type === 'SUBWAY' && !/\bline\b/i.test(name) ? `${name} line` : name;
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
    if (minutes > 0) lines.push(`🚶 ${minutes} min walk to ${target}`);
    walkSeconds = 0;
  };
  for (const st of steps) {
    if (st.travelMode !== 'TRANSIT' || !st.transitDetails) {
      walkSeconds += parseSeconds(st.staticDuration);
      continue;
    }
    const td    = st.transitDetails;
    const stops = td.stopDetails ?? {};
    const from  = stops.departureStop?.name ?? '?';
    const to    = stops.arrivalStop?.name ?? '?';
    flushWalk(from);
    const icon     = VEHICLE_ICONS[td.transitLine?.vehicle?.type] ?? '🚉';
    const towards  = td.headsign ? ` towards ${td.headsign}` : '';
    const depTime  = stops.departureTime ? `${fmtClock(stops.departureTime, timeZone)} ` : '';
    const arrTime  = stops.arrivalTime ? `${fmtClock(stops.arrivalTime, timeZone)} ` : '';
    const count    = td.stopCount ? ` (${td.stopCount} stop${td.stopCount === 1 ? '' : 's'})` : '';
    lines.push(`${icon} ${transitLineLabel(td.transitLine)}${towards} · ${depTime}${from} → ${arrTime}${to}${count}`);
  }
  flushWalk('venue');
  return lines;
}

// Resolves to { minutes, routeLines }. routeLines is the leg-by-leg text for transit, [] otherwise.
// For transit, minutes run from the time the route says to set off until arrivalDate, so the block
// starts when you actually need to leave (including any wait at the far end).
function getRoute(origin, destination, mode, arrivalDate, timeZone) {
  const body = { origin: toWaypoint(origin), destination: toWaypoint(destination), travelMode: ROUTES_MODES[mode] };
  if (mode === 'transit' && arrivalDate) body.arrivalTime = arrivalDate.toISOString();

  return mapsPost(ROUTES_URL, body, { 'X-Goog-Api-Key': MAPS_API_KEY, 'X-Goog-FieldMask': ROUTES_FIELD_MASK })
    .then(data => {
      if (data.error) throw new Error(`Routes API: ${data.error.message ?? data.error.status}`);
      const route = data.routes?.[0];
      if (!route?.duration) throw new Error('Routes API: no route found');
      const durationMinutes = Math.ceil(parseSeconds(route.duration) / 60);
      if (mode !== 'transit') return { minutes: durationMinutes, routeLines: [] };

      const steps   = route.legs?.[0]?.steps ?? [];
      const leaveAt = transitLeaveTime(steps);
      // never shorter than the ride itself (guards against odd timestamps)
      const minutes = leaveAt && arrivalDate
        ? Math.max(durationMinutes, Math.ceil((arrivalDate.getTime() - leaveAt.getTime()) / 60000))
        : durationMinutes;
      return { minutes, routeLines: formatTransitLines(steps, timeZone) };
    });
}

const AIRPORT_BUFFER_MS  = 2 * 60 * 60 * 1000; // 2 hours for check-in + security
const MAX_WALK_MINUTES   = 120;     // a longer "walk" is not a real option
const MAX_TRAVEL_MINUTES = 8 * 60;  // anything longer means the origin is wrong (e.g. another country)

function isFlight(event) {
  return /\bflight\b/i.test(event?.summary ?? '');
}

function isAirportDestination(eventSummary, resolvedAddress) {
  const s = (eventSummary ?? '').toLowerCase();
  const a = (resolvedAddress ?? '').toLowerCase();
  return s.includes('flight') || s.includes('airport') || a.includes('airport');
}

async function getBestTravel(origin, destination, arrivalDate, timeZone) {
  const [transitRes, walkingRes] = await Promise.allSettled([
    getRoute(origin, destination, 'transit', arrivalDate, timeZone),
    getRoute(origin, destination, 'walking', null, timeZone),
  ]);

  const transit = transitRes.status === 'fulfilled' ? transitRes.value : null;
  const walking = walkingRes.status === 'fulfilled' && walkingRes.value.minutes <= MAX_WALK_MINUTES
    ? walkingRes.value : null;

  let best;
  if (!transit && !walking) {
    best = { ...(await getRoute(origin, destination, 'driving', null, timeZone)), mode: 'driving' };
  } else if (walking && (!transit || walking.minutes <= transit.minutes)) {
    best = { ...walking, mode: 'walking' };
  } else {
    best = { ...transit, mode: 'transit' };
  }
  // Maps will happily return a 144-day walk from London to Shanghai; treat that as "no route"
  if (best.minutes > MAX_TRAVEL_MINUTES) {
    throw new Error(`no sensible route (best option is ${best.minutes} min ${best.mode}), so the origin is probably wrong`);
  }
  return best;
}

// Route text (transit only) on top, then the machine-readable line both versions parse
function buildDescription(routeLines, originAddress, destAddress, minutes, modeLabel) {
  const summary = `Auto-generated. From: ${originAddress} | To: ${destAddress} | ~${minutes} min ${modeLabel} ${TRAVEL_TAG}`;
  return routeLines.length ? `${routeLines.join('\n')}\n\n${summary}` : summary;
}

// ─── Calendar helpers ─────────────────────────────────────────────────────────

function isTimed(event) {
  return Boolean(event.start?.dateTime);
}

function isTravelBlock(event) {
  return (event.description ?? '').includes(TRAVEL_TAG);
}

function endMs(event) {
  return new Date(event.end.dateTime).getTime();
}

function startMs(event) {
  return new Date(event.start.dateTime).getTime();
}

function parseTravelBlockAddresses(description) {
  const match = (description ?? '').match(/From: (.+?) \| To: (.+?) \| ~/);
  return match ? { origin: match[1], destination: match[2] } : null;
}

// Arrival query from a flight title:
//   "... to Cork (ORK)"              → "ORK airport"
//   "Flight to Hong Kong (HO 1291)"  → "Hong Kong airport" (Gmail-imported flights: the brackets hold
//                                       the flight number, and the location is the DEPARTURE airport)
function extractFlightArrivalQuery(summary) {
  if (!summary) return null;
  const iata = summary.match(/(?:→|to)\s+[^(→\n]+?\s*\(([A-Z]{3}(?:-\w+)?)\)\s*$/i);
  if (iata) return `${iata[1].trim()} airport`;
  const city = summary.match(/\bflight to\s+([^(]+?)\s*(?:\([^)]*\))?\s*$/i);
  return city ? `${city[1].trim()} airport` : null;
}

// Map<event.start.dateTime → arrivalQuery> for events with a parseable flight destination
function buildFlightArrivalMap(allEvents) {
  const map = new Map();
  for (const e of allEvents) {
    if (!isTimed(e) || isTravelBlock(e)) continue;
    const q = extractFlightArrivalQuery(e.summary);
    if (q) map.set(e.start.dateTime, q);
  }
  return map;
}

// Map<"YYYY-MM-DD" → raw location> keyed on the date the 😴Sleep event ENDS
function buildSleepOverrideMap(allEvents) {
  const map = new Map();
  if (!SLEEP_EVENT_NAME) return map;
  for (const e of allEvents) {
    if (!isTimed(e) || !e.location?.trim()) continue;
    if ((e.summary ?? '').toLowerCase() !== SLEEP_EVENT_NAME) continue;
    map.set(e.end.dateTime.split('T')[0], e.location.trim());
  }
  return map;
}

function looksLikeLodging(event) {
  const text = `${event.summary ?? ''} ${event.location ?? ''} ${event.description ?? ''}`;
  return text.includes(OVERNIGHT_TAG) || LODGING_WORDS.test(text);
}

// Map<"YYYY-MM-DD" → raw location> expanded across multi-day all-day events (hotels, trips, etc.)
function buildOvernightMap(allEvents) {
  const map = new Map();
  for (const e of allEvents) {
    if (isTimed(e) || !e.location?.trim()) continue;
    const startD   = new Date(e.start.date + 'T00:00:00');
    const endD     = new Date(e.end.date   + 'T00:00:00'); // end.date is exclusive in the Calendar API
    const spanDays = (endD - startD) / (24 * 60 * 60 * 1000);
    // A one-day all-day event (birthday, wedding) is not a stay, unless it looks like a hotel booking
    if (spanDays < 2 && !looksLikeLodging(e)) continue;
    // A multi-day event is drawn check-in day through checkout day, so checkout = end.date - 1.
    // A one-day hotel booking sits on the check-in night only, so you wake there on end.date.
    const checkoutD = new Date(endD);
    if (spanDays >= 2) checkoutD.setDate(checkoutD.getDate() - 1);
    let cur = new Date(startD);
    cur.setDate(cur.getDate() + 1); // skip check-in day (first morning waking up there is day+1)
    while (cur <= checkoutD) {      // inclusive of checkout day (still at hotel that morning)
      const localDate = `${cur.getFullYear()}-${String(cur.getMonth()+1).padStart(2,'0')}-${String(cur.getDate()).padStart(2,'0')}`;
      map.set(localDate, e.location.trim());
      cur.setDate(cur.getDate() + 1);
    }
  }
  return map;
}

// A visible "where are you staying?" block, tagged like a travel block so the next run replaces it
// with a real one once a place to stay is in the calendar.
async function insertAwayFlag(calendar, dest, destAddress, arrival) {
  const flagStart = new Date(arrival.getTime() - 30 * 60 * 1000);
  await calendar.events.insert({
    calendarId: 'primary',
    requestBody: {
      summary: '⚠️ Travel time: where are you staying?',
      description: `Auto-generated. From: ${UNKNOWN_ORIGIN} | To: ${destAddress} | ~? min. ` +
                   'This event is far from home and nothing in your calendar says where you are staying, ' +
                   'so no travel time was worked out. Add an all-day event spanning your stay, with the ' +
                   `hotel or address as its location, and the next run replaces this with real travel time. ${TRAVEL_TAG}`,
      start: { dateTime: flagStart.toISOString(), timeZone: dest.start.timeZone },
      end:   { dateTime: arrival.toISOString(),   timeZone: dest.start.timeZone },
      colorId: '8',
    },
  });
  console.log('     ⚠️  Away from home with no place to stay listed: added a "where are you staying?" flag\n');
}

// Deletes a travel block. Returns false if the delete failed.
async function removeTravelBlock(calendar, block, destLabel, reason) {
  try {
    await calendar.events.delete({ calendarId: 'primary', eventId: block.id });
    console.log(`  🔄 "${destLabel}" — ${reason}`);
    return true;
  } catch (e) {
    console.error(`  ✗  Could not delete old travel block for "${destLabel}": ${e.message}\n`);
    return false;
  }
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const auth = loadCredentials();
  await authorize(auth);

  const calendar = google.calendar({ version: 'v3', auth });

  const now          = new Date();
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const future = new Date(startOfToday.getTime() + (LOOKAHEAD_DAYS + 1) * 24 * 60 * 60 * 1000);

  const dayKeyLocal = d =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const refreshDays = new Set();
  for (let i = 0; i < REFRESH_DAYS; i++) {
    const d = new Date(startOfToday);
    d.setDate(d.getDate() + i);
    refreshDays.add(dayKeyLocal(d));
  }

  console.log(`\nFetching events ${startOfToday.toLocaleDateString()} → ${future.toLocaleDateString()}…`);

  const calListRes = await calendar.calendarList.list({ minAccessRole: 'reader' });
  const calendarIds = (calListRes.data.items ?? []).map(c => c.id);
  console.log(`  Found ${calendarIds.length} calendar(s).`);

  const eventPages = await Promise.all(
    calendarIds.map(calId =>
      calendar.events.list({
        calendarId: calId,
        timeMin: startOfToday.toISOString(),
        timeMax: future.toISOString(),
        singleEvents: true,
        orderBy: 'startTime',
        maxResults: 250,
      }).then(r => r.data.items ?? []).catch(() => [])
    )
  );

  const allEvents = eventPages
    .flat()
    .sort((a, b) => {
      const aT = a.start?.dateTime ?? a.start?.date ?? '';
      const bT = b.start?.dateTime ?? b.start?.date ?? '';
      return aT.localeCompare(bT);
    });

  console.log(`  Found ${allEvents.length} event(s) total.`);

  // Build overnight origin override maps
  const sleepOverrideMap  = buildSleepOverrideMap(allEvents);
  const overnightMap      = buildOvernightMap(allEvents);
  const flightArrivalMap  = buildFlightArrivalMap(allEvents);

  // Geocode all unique location strings upfront to resolve ambiguous names
  const rawLocations = new Set([
    HOME_ADDRESS,
    ...allEvents
      .filter(e => isTimed(e) && !isTravelBlock(e) && e.location?.trim())
      .map(e => e.location.trim()),
    ...[...sleepOverrideMap.values()],
    ...[...overnightMap.values()],
    ...[...flightArrivalMap.values()],
  ]);

  // Locations of events set in another time zone are looked up without the home-area bias, so that
  // "Tung Po" on a Hong Kong-time event is not matched to somewhere in London
  const unbiased = new Set(
    allEvents
      .filter(e => isTimed(e) && !isTravelBlock(e) && e.location?.trim() &&
                   e.start.timeZone && e.start.timeZone !== HOME_TZ)
      .map(e => e.location.trim())
  );

  console.log(`  Geocoding ${rawLocations.size} location(s)…`);
  const locationCache = new Map();
  await Promise.all(
    [...rawLocations].map(async loc => {
      const cleaned = loc.replace(/\s*\(.*?\)\s*/g, '').trim(); // strip room suffixes e.g. "(LT12)"
      const result  = await geocodeLocation(cleaned, unbiased.has(loc));
      if (result) {
        console.log(`    "${loc}" → "${result.address}"`);
        locationCache.set(loc, { routing: `place_id:${result.placeId}`, label: result.address, lat: result.lat, lng: result.lng });
      } else {
        locationCache.set(loc, { routing: cleaned, label: cleaned });
      }
    })
  );
  console.log();

  // Travel block map: end time (UTC ms) → event. Numeric keys avoid timezone string mismatches.
  const travelBlockMap = new Map(
    allEvents
      .filter(e => isTimed(e) && isTravelBlock(e))
      .map(e => [new Date(e.end.dateTime).getTime(), e])
  );

  // All timed events with a location are candidates (travel blocks are excluded separately)
  const destinations = allEvents.filter(e =>
    isTimed(e) &&
    !isTravelBlock(e) &&
    e.location?.trim()
  );

  if (destinations.length === 0) {
    console.log('No qualifying events found (events lack a location).');
    return;
  }

  console.log(`Processing ${destinations.length} destination event(s):\n`);

  for (const dest of destinations) {
    const destStart   = new Date(dest.start.dateTime);
    const destLabel   = dest.summary ?? '(no title)';
    const rawDest      = dest.location.trim();
    const destResolved = locationCache.get(rawDest) ?? { routing: rawDest, label: rawDest };
    const destRouting  = destResolved.routing;
    const destAddress  = destResolved.label;

    // Compute effective arrival (2-hr buffer for airports) before idempotency check
    const isAirport        = isAirportDestination(destLabel, destAddress);
    const effectiveArrival = isAirport
      ? new Date(destStart.getTime() - AIRPORT_BUFFER_MS)
      : destStart;

    // Check for an existing travel block — keyed by UTC ms to avoid timezone string mismatches
    const existingBlock = travelBlockMap.get(effectiveArrival.getTime())
                       ?? travelBlockMap.get(destStart.getTime())
                       ?? null;

    // The most recent event with a location that ended within MAX_ORIGIN_GAP_MS, across day boundaries
    const latest = allEvents
      .filter(e =>
        isTimed(e) &&
        !isTravelBlock(e) &&
        e.location?.trim() &&
        e.start.dateTime !== dest.start.dateTime &&
        endMs(e) <= startMs(dest) &&
        startMs(dest) - endMs(e) <= MAX_ORIGIN_GAP_MS
      )
      .sort((a, b) => endMs(b) - endMs(a))[0] ?? null;
    const cameByFlight = Boolean(latest && isFlight(latest));

    // A flight soon after landing is a connection: you never leave the airport
    if (cameByFlight && isFlight(dest)) {
      console.log(`  ✈️  "${destLabel}" — connection after "${latest.summary ?? '(no title)'}", no travel block needed`);
      if (existingBlock) await removeTravelBlock(calendar, existingBlock, destLabel, 'removing travel block for a connection');
      console.log();
      continue;
    }

    // Just landed: the trip starts at the arrival airport. Without one we would route from the
    // departure airport (the event's location), so skip rather than guess.
    const arrivalQuery = cameByFlight ? flightArrivalMap.get(latest.start.dateTime) : null;
    if (cameByFlight && !arrivalQuery) {
      console.log(`  ⚠️  "${destLabel}" — follows "${latest.summary ?? '(no title)'}" but its arrival airport is unknown, skipping\n`);
      continue;
    }

    // First event of the day departs from home (or an overnight place), unless you have just landed
    // (an overnight flight ends on a different day than it starts)
    const destDateStr  = destStart.toLocaleDateString();
    const isFirstOfDay = !cameByFlight && !allEvents.some(e =>
      isTimed(e) &&
      !isTravelBlock(e) &&
      e.location?.trim() &&
      e.start.dateTime !== dest.start.dateTime &&
      new Date(e.start.dateTime).toLocaleDateString() === destDateStr &&
      startMs(e) < startMs(dest)
    );

    const preceding = isFirstOfDay ? null : latest;

    const destISODate    = dest.start.dateTime.split('T')[0]; // YYYY-MM-DD
    const rawOrigin      = isFirstOfDay
      ? (sleepOverrideMap.get(destISODate) ?? overnightMap.get(destISODate) ?? HOME_ADDRESS)
      : (arrivalQuery ?? flightArrivalMap.get(preceding?.start.dateTime) ?? preceding?.location?.trim() ?? HOME_ADDRESS);
    // Starting from home for an event far from home: you are probably away, and nothing says where
    // you are staying. If the event is set in another time zone, or no sensible route from home
    // exists, put a flag in the calendar instead of guessing a starting point. (A day trip in the
    // same time zone, such as London to Birmingham, still gets a normal block from home.)
    const kmFromHome = rawOrigin === HOME_ADDRESS ? distanceKm(locationCache.get(HOME_ADDRESS), destResolved) : null;
    const farAway    = kmFromHome !== null && kmFromHome > AWAY_DISTANCE_KM;
    const awayNoBase = farAway && Boolean(dest.start.timeZone) && dest.start.timeZone !== HOME_TZ;

    const originResolved = locationCache.get(rawOrigin) ?? { routing: rawOrigin, label: rawOrigin };
    const originRouting  = originResolved.routing;
    const originAddress  = awayNoBase ? UNKNOWN_ORIGIN : originResolved.label;
    const originLabel    = awayNoBase ? `Unknown (${Math.round(kmFromHome)} km from home)`
      : isFirstOfDay && rawOrigin !== HOME_ADDRESS ? 'Overnight'
      : rawOrigin === HOME_ADDRESS ? 'Home' : (preceding?.summary ?? originAddress);

    // Blocks for today and tomorrow are re-routed every run, so strikes and closures show up.
    // Later blocks are only rebuilt if their addresses change. "Where are you staying?" flags have
    // no route to re-check.
    const inRefreshWindow = refreshDays.has(destISODate) && effectiveArrival > now;
    let blockCurrent = false; // existing block already has the right addresses and end time
    if (existingBlock) {
      const stored = parseTravelBlockAddresses(existingBlock.description);
      const blockEndsAtNewKey = new Date(existingBlock.end.dateTime).getTime() === effectiveArrival.getTime();
      const sameOrigin = stored && (stored.origin === originAddress || (farAway && stored.origin === UNKNOWN_ORIGIN));
      blockCurrent = Boolean(blockEndsAtNewKey && sameOrigin && stored.destination === destAddress);
      const isFlag = stored?.origin === UNKNOWN_ORIGIN;
      if (blockCurrent && (!inRefreshWindow || isFlag)) {
        console.log(`  ✓  "${destLabel}" — travel block up to date, skipping\n`);
        continue;
      }
    }

    // Swap the existing block (if it is out of date) for a "where are you staying?" flag
    const flagInstead = async () => {
      if (existingBlock && blockCurrent) {
        console.log('     Keeping the existing travel block\n');
        return;
      }
      if (existingBlock && !await removeTravelBlock(calendar, existingBlock, destLabel, 'address changed, replacing travel block')) return;
      await insertAwayFlag(calendar, dest, destAddress, effectiveArrival);
    };

    try {
      console.log(`  📍 "${destLabel}" at ${destStart.toLocaleTimeString()}${blockCurrent ? ' (re-checking route)' : ''}`);
      console.log(`     Origin: ${originLabel}`);

      if (awayNoBase) {
        await flagInstead();
        continue;
      }

      let best;
      try {
        best = await getBestTravel(originRouting, destRouting, effectiveArrival, dest.start.timeZone);
      } catch (e) {
        if (!farAway) throw e;
        console.log(`     No sensible route from home (${e.message})`);
        await flagInstead();
        continue;
      }
      const { minutes: travelMinutes, mode, routeLines } = best;

      if (travelMinutes <= 0) {
        console.log(`     ⏭  Skipped — same location as origin\n`);
        if (existingBlock && !blockCurrent) await removeTravelBlock(calendar, existingBlock, destLabel, 'address changed, removing travel block');
        continue;
      }

      const travelStart = new Date(effectiveArrival.getTime() - travelMinutes * 60 * 1000);
      const modeLabel   = mode === 'transit' ? 'by transit' : mode === 'walking' ? 'on foot' : 'by car';
      const modeIcon    = MODE_ICONS[mode];

      if (preceding && travelStart < new Date(preceding.end.dateTime)) {
        console.log(`     ⚠️  Travel block overlaps with "${preceding.summary ?? '(no title)'}"`);
      }

      const requestBody = {
        summary: `${modeIcon} Travel time`,
        description: buildDescription(routeLines, originAddress, destAddress, travelMinutes, modeLabel),
        start: { dateTime: travelStart.toISOString(),      timeZone: dest.start.timeZone },
        end:   { dateTime: effectiveArrival.toISOString(), timeZone: dest.start.timeZone },
        colorId: '8',
      };

      if (existingBlock) {
        const unchanged = blockCurrent &&
          new Date(existingBlock.start.dateTime).getTime() === travelStart.getTime() &&
          existingBlock.summary === requestBody.summary &&
          existingBlock.description === requestBody.description;
        if (unchanged) {
          console.log(`     ✓  Route unchanged, nothing to update\n`);
          continue;
        }
        await calendar.events.patch({ calendarId: 'primary', eventId: existingBlock.id, requestBody });
        console.log(`     🔄 Updated to ${travelMinutes}-min block ${modeLabel} (leaves ${travelStart.toLocaleTimeString()})\n`);
      } else {
        await calendar.events.insert({ calendarId: 'primary', requestBody });
        console.log(`     ✓  Created ${travelMinutes}-min block ${modeLabel} (leaves ${travelStart.toLocaleTimeString()})\n`);
      }
    } catch (err) {
      console.error(`     ✗  Failed for "${destLabel}": ${err.message}`);
      // A block for the old addresses is wrong now; one that was only being re-checked is kept
      if (existingBlock && !blockCurrent) await removeTravelBlock(calendar, existingBlock, destLabel, 'address changed and no new route, removing travel block');
      else if (existingBlock) console.log('     Keeping the existing travel block');
      console.log();
    }
  }

  console.log('Done.');
}

main().catch(err => {
  console.error('Fatal:', err.message);
  process.exit(1);
});
