# Calendar Travel Time

Automatically adds travel time blocks to your Google Calendar. For each event with a location, it calculates how long it takes to get there (by public transit or walking, whichever is shorter) and creates a calendar block ending at the event start time. It runs as a Google Apps Script inside your Google account, once a day, so there is nothing to install and no computer that has to be switched on.

## What it does

- Scans your Google Calendar for the next 14 days
- For every timed event with a location, calculates travel time using Google Maps
- Creates a colour-coded travel block before each event, starting when the route says to leave
- For transit, lists the route leg by leg in the block's description (see [Route details](#route-details-in-the-description))
- Re-checks today's and tomorrow's blocks on every run, so strikes and closures show up
- Skips or updates blocks automatically if events change
- Chains events across the day (routes from your last event's location, not always from home)
- Detects flight events and adds a 2-hour airport buffer before departure
- Uses hotel/trip all-day events as your home base for those days (draw them from check-in day through checkout day)
- Override your home address for a day by adding a location to your daily Sleep event
- On request: add a **Go Home** event and it resizes itself to the trip from your last event to wherever you sleep that night. See [Go Home](#go-home-optional-on-request)

---

## Setup

### 1. Maps API key
1. In [Google Cloud Console](https://console.cloud.google.com/), create a project and enable the **Geocoding API** and **Routes API**. (Routes API replaces the legacy Distance Matrix API, which new projects can no longer enable.)
2. Create an API key (Credentials, then Create credentials, then API key).
3. Under **API restrictions** limit the key to those two APIs.

### 2. Create the script
1. Go to [script.google.com](https://script.google.com) and create a **New project**.
2. Replace the contents of `Code.gs` with [`apps-script/Code.gs`](apps-script/Code.gs). To use Go Home (below), also add a script file named `GoHome` (the **+** next to Files, then **Script**) and paste in [`apps-script/GoHome.gs`](apps-script/GoHome.gs). Both files must be in the same project: Go Home reuses `Code.gs`'s helpers.
3. Open **Project Settings**, tick **Show "appsscript.json" manifest file in editor**, then replace the manifest with [`apps-script/appsscript.json`](apps-script/appsscript.json). Change `timeZone` if you are not in London.

### 3. Script Properties (your private settings)
In **Project Settings, Script Properties**, add:

| Property | Value |
|---|---|
| `HOME_ADDRESS` | Your default departure address |
| `GOOGLE_MAPS_API_KEY` | The key from step 1 |
| `SLEEP_EVENT_NAME` | *(optional)* name of your daily sleep event, e.g. `😴Sleep`. A location on that event overrides home for the next morning. |
| `MAP_BOUNDS` | *(optional)* `south,west\|north,east` box that biases address lookups. Leave unset for the London default, or set `none` for no bias. |
| `DRY_RUN` | *(optional)* `true` to log what would happen without changing your calendar |

These stay in your Google account. They are not part of the code.

### 4. Authorise and test
1. Select `checkSetup` and press **Run**. Approve the permissions when asked (calendar access and external requests). It prints which properties are set, never their values.
2. Set `DRY_RUN` to `true`, run `main`, and read the **Execution log**. It lists the blocks it would create or replace.
3. Remove `DRY_RUN` (or set it to `false`) and run `main` again to create the blocks.

### 5. Run it daily
Run `installTrigger` once. It creates a trigger that runs `main` every day between 07:00 and 08:00. Under **Triggers** you can set failure notifications so Google emails you if a run crashes.

## Go Home (optional, on request)

Add an event titled **Go Home** (any capitalisation) to your primary calendar, starting when you plan to leave. Within a minute or so the script stretches its end time to cover the trip and adds a `🏠 Auto:` line to the description explaining the estimate. Your own description text is kept.

- **Start time:** stays exactly as you set it. Only the end moves.
- **From:** the location of the last event that began before Go Home and ended no more than 4 hours before it. A Sleep event with a location counts, so a Go Home the morning after a sleepover starts from your friend's place (unless something else, like brunch, began after the Sleep event). Events with no location (calls, a Sleep event at home), declined events and travel blocks are skipped. A flight titled like `BA123 to London (LHR)` counts as its arrival airport.
- **To:** where you sleep that night. That is a Sleep event with a location that night, otherwise a multi-day hotel/trip all-day event covering that night, otherwise `HOME_ADDRESS`. Draw hotel/trip events from check-in day through checkout day (the travel blocks and Go Home both read them that way, and one-night stays count). Check-in night goes to the hotel and checkout night goes home. Before 04:00 counts as the previous night.
- **Estimate:** the same Maps lookup as the travel blocks (transit or walking, whichever is shorter; driving if neither works), leaving at your start time, plus 5 minutes, rounded up to 5.

Setup: run `installGoHomeTrigger` once. It installs a trigger that fires whenever your primary calendar changes and sizes any Go Home events already there. It is separate from the daily trigger: the daily run never touches Go Home events, and Go Home never adds travel blocks. Most calendar changes find no Go Home event and finish without calling Maps. Once sized, a Go Home is only recalculated if its start time, the event it starts from, or where you sleep that night changes. `DRY_RUN` applies here too.

---

## Overnight / travel overrides

| Situation | What to do |
|---|---|
| Staying at a friend's | Add their address to your Sleep event for that night |
| Hotel booking (all-day event from check-in day to checkout day) | Add the hotel address to the event's Location field — it will be used automatically for the days you're there |
| Changing your home address | Edit `HOME_ADDRESS` in Script Properties |

---

## Notes

- Travel blocks are tagged `[travel-auto]` in their description so the script can find and update them.
- Flights get a 2-hour check-in buffer before departure. An event counts as a flight if its title contains `flight` or `airport`, or its location resolves to an airport.
- A flight that departs within 12 hours of another flight landing is treated as a connection: no travel block, and any old one is removed.
- After a flight, the next trip starts at the arrival airport, read from the title (`to Cork (ORK)` or Gmail's `Flight to Hong Kong (HO 1291)`), even if you land on a different day. If the arrival can't be read, that trip is skipped rather than routed from the departure airport.
- **Away from home with no place to stay listed:** if the first event of a day is more than 150 km from home and is set in another time zone (or has no sensible route from home), the script doesn't guess. It adds a grey "⚠️ Travel time: where are you staying?" block before the event instead. Add an all-day hotel event with the address as its location, and the next run replaces the flag with real travel time. A day trip in your own time zone (e.g. London to Birmingham) still gets a normal block from home.
- A one-day all-day event counts as a stay (one night) only if it looks like lodging (a hotel name, "Airbnb", etc., or `[overnight]` in its description), so a wedding or birthday venue isn't mistaken for your hotel.
- Locations of events set in another time zone are looked up without the London bias, so "Tung Po" on a Hong Kong-time event resolves in Hong Kong.
- Running `main` by hand at any time is safe. Blocks for today and tomorrow are re-routed and updated in place if the route changed; later blocks are only rebuilt if their addresses change. "Where are you staying?" flags are left alone until you add a place to stay.
- **Upgrading from an older version:** enable the **Routes API** on your Cloud project and add it to your key's API restrictions, or every route will fail. Distance Matrix is no longer used.
- Events whose location Google Maps cannot route (virtual meetings, vague names) are logged as failures and skipped. So are routes over 8 hours, and walks over 2 hours don't count as an option: either means the starting point is wrong.
- A run is limited to 6 minutes by Apps Script, which is plenty for two weeks of events.
- Don't publish your script project's ID or share the script with others. Anyone who can edit it can read your Script Properties.

## Route details in the description

Transit blocks list each leg on its own line, above the usual summary line:

```
🚶 6 min walk to Euston
🚇 Northern line towards Morden · 14:38 Euston → 14:49 Bank (4 stops)
🚶 3 min walk to venue

Auto-generated. From: … | To: … | ~28 min by transit [travel-auto]
```

Times are in the event's own time zone. Walking and car blocks keep the summary line only, and Go Home notes don't list the route. The route comes from the timetable at the time of the run, not live disruption data. Keep the summary line as the last line: the script reads it to recognise its own blocks.
