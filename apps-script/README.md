# Calendar Travel Time: Google Apps Script version

Runs inside your Google account on a timer. There is nothing to install, no token files and no computer that has to be switched on.

## Setup

### 1. Maps API key
1. In [Google Cloud Console](https://console.cloud.google.com/), create a project and enable the **Geocoding API** and **Routes API**.
2. Create an API key (Credentials, then Create credentials, then API key).
3. Under **API restrictions** limit the key to those two APIs.

### 2. Create the script
1. Go to [script.google.com](https://script.google.com) and create a **New project**.
2. Replace the contents of `Code.gs` with the `Code.gs` from this folder. To use Go Home (below), also add a script file named `GoHome` (the **+** next to Files, then **Script**) and paste in `GoHome.gs`. Both files must be in the same project: Go Home reuses `Code.gs`'s helpers.
3. Open **Project Settings**, tick **Show "appsscript.json" manifest file in editor**, then replace the manifest with `appsscript.json` from this folder. Change `timeZone` if you are not in London.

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
- **To:** where you sleep that night. That is a Sleep event with a location that night, otherwise a multi-day hotel/trip all-day event covering that night, otherwise `HOME_ADDRESS`. Draw hotel/trip events from check-in day through checkout day (both scripts read them that way, and one-night stays count). Check-in night goes to the hotel and checkout night goes home. Before 04:00 counts as the previous night.
- **Estimate:** the same Maps lookup as the travel blocks (transit or walking, whichever is shorter; driving if neither works), leaving at your start time, plus 5 minutes, rounded up to 5.

Setup: run `installGoHomeTrigger` once. It installs a trigger that fires whenever your primary calendar changes and sizes any Go Home events already there. It is separate from the daily trigger: the daily run never touches Go Home events, and Go Home never adds travel blocks. Most calendar changes find no Go Home event and finish without calling Maps. Once sized, a Go Home is only recalculated if its start time, the event it starts from, or where you sleep that night changes. `DRY_RUN` applies here too.

## Notes
- Travel blocks are tagged `[travel-auto]`, and the same description format as the Node version is used, so the two versions recognise each other's blocks.
- Events whose location Google Maps cannot route (virtual meetings, vague names) are logged as failures and skipped. That is expected.
- Transit blocks list the route leg by leg in their description (line, direction, stops and times); walking and car blocks don't. Today's and tomorrow's blocks are re-routed on every run and updated in place, so strikes and closures show up. See the main README for an example.
- **Upgrading from an older version:** enable the **Routes API** on your Cloud project and add it to your key's API restrictions, or every route will fail. Distance Matrix is no longer used.
- A run is limited to 6 minutes by Apps Script, which is plenty for two weeks of events.
- Don't publish your script project's ID or share the script with others. Anyone who can edit it can read your Script Properties.
