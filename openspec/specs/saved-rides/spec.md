# Roadbooks and Rides Specification (saved-rides)

## Purpose

Keep rides the rider wants to keep, make later planning different from them,
learn from ratings, and hold everything needed to ride them again.

## Requirements

### Requirement: Library storage

The library SHALL be one SQLite file whose schema version is stored in it. On
open, pending migration steps SHALL run once each, in order, each in a
transaction with its version bump, so that a failing step leaves the file
unchanged. Before the first pending step on an existing file, a copy SHALL be
written next to it (`<file>.bak-v<version>`). A library newer than the app
SHALL be refused without being changed. A second process opening the file
during a migration SHALL wait for it.

#### Scenario: Migration fails midway

- **WHEN** a step fails after changing some tables
- **THEN** the library is at its previous version with its previous content, and the error names the step and the backup

### Requirement: Roadbooks and rides

The library SHALL keep **roadbooks** (the design of a loop or trip) and **rides** (a roadbook on one date). A roadbook SHALL hold the waypoints, legs, route line, grid footprint, road mix, preferences used, cameras and stop candidates, its rating and notes, and its versions. A ride SHALL hold its roadbook and the version it uses, date, departure, start, the day's data (daylight, forecast, conditions, stop plan), status (planned, ridden, cancelled), recorded track, notes and the day's rating. There SHALL be at most one ride per roadbook and date; a ride with no date yet (a plan saved without one) SHALL be allowed. Numbers name roadbooks; a ride is named by its roadbook and its date.

#### Scenario: Same loop, two Saturdays

- **WHEN** the rider rides roadbook 7 on two dates
- **THEN** the library holds one roadbook and two rides, each with its own forecast and stop plan

### Requirement: Migration of existing libraries

Libraries from before roadbooks SHALL be migrated once (schema step 2): each saved ride becomes a roadbook with the same number; it also becomes a ride with its date and day data; the saved ride's rating and notes go to the roadbook; notes taken during a ride go to the ride of their day, created as ridden when missing; a parent link becomes "variant of"; numbers of deleted rides are never reused. A backup SHALL be written before.

#### Scenario: Two saved rides and a note

- **WHEN** a library from before roadbooks holds ride 1 (dated 2026-10-10), ride 2 copied from it (dated 2026-10-11, rated 4) and a note left on ride 2 on 2026-10-04, ride 3 having been deleted
- **THEN** roadbooks 1 and 2 exist with their rides on those dates, roadbook 2 is a variant of 1 and keeps its rating of 4, and a ridden ride of 2026-10-04 holds the note
- **AND** the next roadbook saved is number 4

### Requirement: Saving

A roadbook SHALL be saved only on request, from a route id routed in the session, under a name (default the planner's title), with a first ride, dated when the plan has a date. Saving after a change to the roadbook in hand (opened for a change, or saved earlier in the session) SHALL change it in place (Requirement "Editing a roadbook"); a separate roadbook, recorded as a variant, SHALL be saved only when asked (`/save --copy`, `asCopy`). A new ride planned in the same MCP session SHALL be saved as a new roadbook. Stored: name, home, date, departure, waypoints, legs, speed profile, preferences actually used (including the motorway setting of that trip), requests, itinerary text, map link, route line, 500 m grid footprint, session usage.

#### Scenario: Save with an unknown route id

- **WHEN** the route id was not routed in this session
- **THEN** the save is refused

#### Scenario: The saved roadbook's number is `roadbookId`

- **WHEN** a client saves a ride, copies a roadbook or lists the library near a place
- **THEN** each result carries the roadbook's number as `roadbookId` (and `derivedFromRoadbookId` for the roadbook a ride was derived from)

### Requirement: Extras gathered after save and on refresh

Right after a save, on every `refresh`, when a ride is planned from a roadbook and in the briefing, the system SHALL gather and store what a ride needs: route-bound extras (fixed cameras, fuel and café shortlists) on the roadbook, gathered again when its route changes; day-bound extras (daylight, the forecast within range, conditions, the stop plan) on the ride. A lookup that fails SHALL keep the previous result and record the reason; the view SHALL show it.

#### Scenario: Forecast lookup fails on refresh

- **WHEN** roadbook 7 is refreshed and the weather lookup times out
- **THEN** the ride keeps the forecast gathered last time, the reason is recorded, and the view says "Weather: last lookup failed (timeout), showing the previous result. Run: npm run rides -- refresh 7"

### Requirement: Refresh

`refresh` SHALL re-route the saved waypoints with the ride's own motorway setting, update distance, times, road mix, leg names and route line, then gather the extras. `refresh --stops` SHALL rebuild only the stop plan from the current bike profile, using cached candidates. Refresh SHALL NOT rewrite the itinerary text. When the re-route gives a different number of legs than the roadbook has, refresh SHALL leave it unchanged and fail with "Roadbook #N now routes into X legs instead of Y; not updated.".

#### Scenario: Refresh a saved loop

- **WHEN** the rider runs `rides refresh 7`
- **THEN** roadbook 7 is routed again with its own motorway setting, its distance, times, leg names and route line are updated, and the old and new distance and time are printed
- **AND** its itinerary text is unchanged

#### Scenario: Re-route changes the legs

- **WHEN** roadbook 7 has four legs and its waypoints now route into five
- **THEN** refresh stops with "Roadbook #7 now routes into 5 legs instead of 4; not updated." and roadbook 7 keeps its figures, legs and route line

#### Scenario: Stops only

- **WHEN** the rider changes the bike's tank range and runs `rides refresh 7 --stops`
- **THEN** only the stop plan of roadbook 7 is rebuilt, from the cached candidates, and printed

#### Scenario: Refresh while the map service is down

- **WHEN** a saved ride's stops are rebuilt while the map service does not answer, a lookup for the same route already running
- **THEN** the refresh waits for that lookup instead of starting a second one, fails within the lookup's time limit, and the ride keeps its previous stops

### Requirement: Duplicate avoidance

The planner SHALL read the library at the start; candidates sharing 70% or more of their grid cells with a roadbook SHALL be rejected unless repeats are allowed or the ride is the one being evolved; 40% or more SHALL be mentioned as similar. Saving a candidate that duplicates a roadbook outside the session's lineage SHALL be refused unless explicitly forced. Both the planner's warning and the refusal SHALL offer to ride that roadbook again on the rider's day (planning a ride from it) instead of a new plan.

#### Scenario: Same request twice

- **WHEN** a plan reproduces a ride saved earlier
- **THEN** the save is refused with the duplicate named, and the planner offers to open the existing ride

### Requirement: Ratings

Roadbooks and their legs SHALL be rateable 0 to 5 with a note, from the CLI,
the prompt, the menu and the `rateRide` MCP tool; 0 means never again. A ride
(a roadbook on a day) SHALL be rateable 0 to 5 for how the day went (`rides
rate-day`, `rateRide` with `day`); that rating SHALL mark the ride ridden and
SHALL NOT count as a rating of the roads. Every rating SHALL record when it
was given.

#### Scenario: A cold day on a loved loop

- **WHEN** roadbook 7 is rated 5 "superb bends" and its ride of Saturday is rated 2 "freezing, fog" with `rides rate-day`
- **THEN** roadbook 7 keeps 5 "superb bends", Saturday's ride is ridden, and the roadbook's view lists it with ★★☆☆☆ "freezing, fog"

### Requirement: Ratings by precision

Ratings SHALL steer planning square by square (500 m cells), the narrowest
winning: a stretch over a leg over a roadbook, and between two of the same
kind the most recent. Squares whose winning rating is 0-1 are avoided, 4-5
loved, 2-3 neutral. Every routed trip SHALL report its share on avoided and on
loved roads; 10% or more on avoided roads SHALL make the loop invalid unless
nothing else meets the hard limits, in which case the planner SHALL say so.
Legs and stretches rated 4-5 SHALL be offered as building blocks, with their
coordinates.

#### Scenario: Cobbles inside a loved loop

- **WHEN** roadbook 7 is rated 5 and a stretch inside it is rated 0
- **THEN** the stretch's squares are avoided and the rest of the loop is loved

### Requirement: A roadbook rating judges the loop

A roadbook rated 4-5 SHALL lift its roads as the weakest source. A roadbook
rated 0-1 SHALL NOT spread to its roads; a candidate sharing 50% or more of its
squares with a roadbook rated 0-1 (other than the one being changed) SHALL be
invalid as a new proposal unless the rider asks for it, and the planner SHALL
be given the rider's words. When the rider rates a roadbook 0-1 the system
SHALL ask whether the roads or the way the loop was put together were bad;
"the roads" SHALL also give each of its legs that rating. Existing roadbook
ratings of 0-1 SHALL be copied onto their unrated legs once (schema step 3).

#### Scenario: A badly built loop

- **WHEN** the rider rates roadbook 9 at 1, "too many villages on the way back", and answers "the loop"
- **THEN** its roads stay usable in later plans, and a new loop sharing more than half of its roads is not proposed as new

### Requirement: Editing a roadbook

Opening a roadbook SHALL seed the model with its structured data (not the old conversation); a change or new date re-routes and re-checks weather; a question is answered without replanning; overlap with the roadbook is expected.

Saving a change SHALL replace the roadbook's design (waypoints, legs, route line, figures, itinerary) under the same number, keeping the previous design as a version with the change that replaced it; the roadbook's own rating and notes stay. Leg ratings of the replaced legs SHALL be kept as ratings of those stretches of road. Planned rides still ahead (dated today or later, or undated) SHALL move to the new version, marked as needing a refresh, and the save SHALL name them ("now follow the new route; refresh before riding"); rides done (ridden, or dated before today) SHALL keep their version. A day named in the change SHALL be planned on the new version. The rider SHALL be able to list versions, bring one back (the current design kept as a version too) and copy a roadbook as a separate variant (`rides versions|restore|copy`, MCP `restoreRoadbook` and `copyRoadbook`, versions shown with the roadbook).

#### Scenario: Longer loop

- **WHEN** the rider opens roadbook 7, asks for 50 km more and saves
- **THEN** roadbook 7 has the longer route and version 2, version 1 is listed with "50 km longer", and no new roadbook exists

#### Scenario: Undo

- **WHEN** the rider restores version 1 of roadbook 7
- **THEN** roadbook 7 has the original route again as version 3, and versions 1 and 2 are both kept

### Requirement: Rides keep what was ridden

A ride SHALL be shown, briefed and reviewed with the design of the version it uses, not the roadbook's current one: route, legs, figures and route-bound extras from that version, day data from the ride. A version referenced by a ride SHALL never be changed or deleted, except with its roadbook. The rider SHALL be able to keep a planned ride on the version it had before a change (`rides keep <roadbook> <day>`, MCP `keepRoadbookVersion`). A planned ride whose date has passed SHALL be listed as "date passed: ridden or cancelled?" until the rider rates its day, reviews it or cancels it.

#### Scenario: Change after a ride

- **WHEN** roadbook 7 was ridden on Saturday, then made 50 km longer
- **THEN** Saturday's ride still shows, exports and reviews the original route, and only next Sunday's planned ride follows the longer one, named when the change is saved

#### Scenario: Notes on an earlier version

- **WHEN** notes left on Saturday are reviewed after roadbook 7 was changed
- **THEN** they are placed on Saturday's route, not on the new one

### Requirement: Start point

Where a roadbook starts SHALL be read from its first leg: its coordinates for lookups (daylight, place names, refresh) and its town for labels ("from Thuin"), so a loop started away from the rider's home is not located or labelled at the home. A roadbook without legs SHALL fall back to its saved home. A roadbook's view SHALL list its rides with date, departure, status and the day's rating.

#### Scenario: Loop from Thuin

- **WHEN** a roadbook saved in a session at home starts and ends in Thuin
- **THEN** lists, the briefing, the GPX and the Markdown say "from Thuin", and daylight is computed at Thuin

### Requirement: Listing roadbooks and rides

The library SHALL be listable at two levels, 20 lines per page: roadbooks
(newest first, each with its ride count and next planned date) and rides
(by date, latest first, rides with no date yet last; each with its date,
departure, roadbook number and name, distance, time and status). Each page
SHALL end with its number, the page count and the total, and how to get the
next page: the command in the terminal, the page to ask for in MCP. A page
beyond the last SHALL say so and name the last page.

#### Scenario: Forty-five rides

- **WHEN** the rider lists rides and the library holds 45
- **THEN** the 20 latest are shown with "Page 1 of 3 (45 rides)" and how to see page 2

### Requirement: Planning a ride from a roadbook

The rider SHALL be able to plan a ride from a saved roadbook on a day, in a
sentence ("plan a ride from roadbook 7 on Saturday at 9", or "plan a ride on
Saturday" once a roadbook is in view) and by command (`rides plan <roadbook>
<day> [time]`, `/plan <day> [time]`, the MCP tool `planRide` and prompt
`plan-from`). Days SHALL be understood as dates, 17/10, today, tomorrow or a
weekday (English or French); times as 9, 9:30, 9h30 or 2pm; the departure
SHALL default to the roadbook's shown ride. It SHALL add a ride to that
roadbook, or update the ride already on that day, without copying the
roadbook; gather the day's data (daylight, forecast, conditions, stop plan)
onto that ride; and return the briefing with its verdict and the navigation
links. In the terminal it SHALL make no model call. A past day, an unknown
roadbook or a time that cannot be read SHALL be refused, adding nothing. A
sentence that asks for anything beyond a day and a time ("50 km longer") SHALL
go to the planner as a change.

#### Scenario: Same loop next Saturday

- **WHEN** the rider says "plan a ride from roadbook 7 on Saturday at 9"
- **THEN** roadbook 7 has one more ride, dated Saturday, leaving 09:00, with its forecast and stop plan, and no new roadbook exists

#### Scenario: In view

- **WHEN** the rider shows roadbook 7, then says "plan a ride on Sunday"
- **THEN** the ride is added to roadbook 7

### Requirement: Library management

The CLI SHALL list, show (plain or Markdown), rate, rate a leg, export, refresh, delete, cancel, tidy and clear the cache without a model call.

#### Scenario: Show without a model

- **WHEN** the rider runs `rides show 7 --md`
- **THEN** roadbook 7 is printed as Markdown and no model call is made

### Requirement: Deleting and cancelling

The rider SHALL be able, in the terminal and over MCP, to delete a roadbook,
to cancel a planned ride (kept, shown as cancelled) and to delete a ride, a
ride being named by its roadbook and its day. Before a delete, the rider SHALL
be told what goes with it (the roadbook's rides and notes) and that road
ratings stay, since they are about the roads; the delete SHALL happen only
once the rider confirms: a yes/no question in the terminal (`--yes` to skip
it; refused without a terminal and without `--yes`), a dialog in MCP clients
that have one, else a second call with `confirm` after the rider said yes in
the chat. MCP delete tools SHALL be marked destructive.

#### Scenario: Delete a roadbook in Claude Code

- **WHEN** the rider says "delete roadbook 7"
- **THEN** a dialog names roadbook 7, its 3 rides and 2 notes, and nothing is deleted unless the rider confirms

### Requirement: Tidy

`rides tidy` SHALL remove expired lookups from the cache, fold the journal
into the library file and compact it, report the size before and after, and
list the other files in the data folder (migration backups, old libraries)
with their sizes, without deleting them. Traces SHALL be kept. The MCP server,
like the terminal app, SHALL remove expired lookups when it starts.

#### Scenario: Tidy a library with a backup

- **WHEN** the cache holds one expired and one fresh lookup and the data folder holds `library.db.bak-v0`
- **THEN** `rides tidy` removes the expired lookup only, reports the library size before and after, and lists `library.db.bak-v0` with its size as not touched
- **AND** the traces and the saved roadbooks are kept

### Requirement: Ride-day briefing

`today [roadbook] [day]` and the `rideBriefing` tool (`roadbook`, `date`) SHALL take that roadbook's ride on that day, else the roadbook's shown ride, else the next planned ride of any roadbook (soonest date, then earliest departure), refresh that ride's day data, and SHALL report daylight and the return time with breaks, the stop plan rebuilt with opening hours at arrival, the forecast now at four points of the route, traffic at departure when available, and the stored cameras, ending with GO, GO with caution or NO-GO and the reasons. When the forecast models disagree at a point (see the weather-daylight capability), the briefing SHALL say so as a caution, with the hour and the range, and the verdict SHALL use the cautious reading. It SHALL make no model call.

#### Scenario: Rain likely

- **WHEN** a point of the route has 50% or more rain probability for the riding hours
- **THEN** the verdict is NO-GO with the rain risk listed

#### Scenario: Forecast models disagree

- **WHEN** at the start of the route one forecast model is dry at 9h while another gives 2.9 mm
- **THEN** the briefing lists the caution "Forecast models disagree at start: ..." with the hour and the range, and the rain risk is judged on the 2.9 mm

### Requirement: Read uploaded rides from the library

The library commands `show-recorded` and `export-recorded` SHALL read an uploaded ride by its recording id, without requiring a roadbook, as specified by the multi-user-server capability.

#### Scenario: A free ride in the library

- **WHEN** the rider exports an uploaded free ride by its id
- **THEN** its original GPX is returned, even though no roadbook is linked.
