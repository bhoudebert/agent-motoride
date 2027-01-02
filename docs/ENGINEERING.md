# Engineering notes

How agentMotoride is built, measured and changed. For how to use it, see the [rider's guide](https://bhoudebert.github.io/agent-motoride/guide/) ([source](guide/)); for why it is built this way, the [decision records](adr/); for what it does, the [specs](../openspec/specs/); for how a change goes from idea to release, [EVOLVING.md](EVOLVING.md).

## How it works

```
CLI (src/index.ts)
  └─ planner session (src/agent.ts)
       └─ Claude API, SDK tool runner loop, schema-validated final answer
            ├─ scoutAreas     ─> 2-4 scouts in parallel (src/scouts.ts), each its own small session
            │                      ├─ searchRoads ─> OpenStreetMap / Overpass
            │                      ├─ calculateTrip ─> Valhalla
            │                      └─ getWeather ─> Open-Meteo
            ├─ listSavedRoadbooks ─> SQLite (data/agentmotoride.db)
            ├─ getWeather     ─> Open-Meteo
            ├─ searchRoads    ─> OpenStreetMap / Overpass
            ├─ calculateTrip  ─> Valhalla
            └─ getTraffic     ─> TomTom (optional)
       every step ─> trace table (replay with `rides trace`)
```

1. `src/index.ts` parses arguments, runs the menu and the refine prompt, and
   maps API errors to readable messages.
2. `src/agent.ts` opens a session: system prompt, the rider's settings, and the
   tools. Nothing is sent until the first message.
3. The SDK tool runner loops: the model asks for tool calls, the runner executes
   them locally (several at once when the model asks for several) and returns
   the results, until the model answers without calling a tool. The loop is
   capped at 40 rounds per turn.
4. For a new leisure ride the model first calls `scoutAreas` with two to four
   candidate areas. Each scout is a separate, cheaper model session with four
   tools, running in parallel with the others; it asks the road memory first,
   finds roads, assembles and routes a loop, checks the weather, and reports a
   candidate with its route id. The planner compares the reports, confirms what matters, and presents
   the best. Scouts are not used for edits, questions or commutes.
5. The final answer is not free text: the API validates it against a schema
   (`src/schema.ts`) with two fields, the message for the rider and the routed
   trip it presents (route id, date, departure, name). That is what `/save`
   stores, so the saved figures come from the routing result, never from prose.
6. Every step, planner and scouts alike, is written to the trace table: the
   rider's messages, each model response with its tokens and tool calls, each
   tool call with input, output and duration, and the final answer.

The model is instructed to treat your constraints as hard limits, to state
only what the tools returned, and to say so when something could not be
verified.

The code then checks what it presents (`src/checks.ts`): the distance and
riding-time caps read from the rider's words, no motorway when forbidden, no
repeat of a roadbook, under 10% on roads rated 0-1, the stated distance equal
to the routed one, and, while motorways are forbidden, fast expressways under
the rider's ceiling (`maxFastPct`, 25% by default, 100 for none). A failure goes
back to the planner once. A slow-zone or long-straight share over its target is not a failure:
it comes back as a note to say, with no second model call.

Long straights (ADR 0025) are measured in `profileLegs` (`src/tools/trip.ts`)
on the route line of each leg by `straightRuns` (`src/geometry.ts`): greedy
runs whose points all stay within 50 m of the chord from the run's first point,
ending where the line leaves that corridor or turns back, kept from 2 km
(chord length). Each is named after the road its edges mostly carry. The
target (`maxStraightPct`, 15%) ranks above the 50 zones in the planner's and
scouts' instructions and in the order of scout reports. `planStops` refuses
a departure already past, by the session's clock.

The planner uses adaptive thinking and enables the API's server-side refusal
fallback, which reruns the request on another model if a safety classifier
declines it. Remove the `betas` and `fallbacks` lines in `src/model.ts` to turn
that off.

### Scouts

| Setting             | Default             | Meaning                                                   |
| ------------------- | ------------------- | --------------------------------------------------------- |
| `RIDE_SCOUT_MODEL`  | `claude-sonnet-5-5` | Model each scout runs on                                  |
| `RIDE_SCOUT_EFFORT` | `low`               | Scouts do narrow, well-briefed work; low effort is enough |

At most four scouts per call, each capped at 14 tool rounds. Their tokens count
in the session's usage and cost. Road searches are serialised across scouts so
the public OpenStreetMap server is never hit by several at once; routing and
weather calls run in parallel. A scout that fails does not fail the plan: the
planner is told which scout failed and why.

Under an MCP client with no API scouts (`RIDE_SCOUTS=0` or no key), the server
instructions and the planning guidance hand the client the same scout brief
and ask it to start one subagent per area in parallel (Claude Code's Agent
tool), on the rider's plan. The subagents call this same server, so their
routeIds are valid for the planner; `scoutAreas` called anyway returns the
guidance and each area's brief (ADR 0021). Their road searches reach the road
memory, and so do their verdicts: the brief asks each subagent to call
`reportScout` before answering, and the server traces that as a scout's report
(`scout:<area>`, kind `answer`), with distance, open-road and 50-zone shares and
the place taken from the routed loop it names (or the area's town when none),
never from the text. The terminal planner is untouched.

### Replaying a session

```bash
npm run rides -- runs             # find the run id
npm run rides -- trace 7          # timeline: messages, model calls, tool calls, scouts, answer
npm run rides -- trace 7 --full   # with every payload in full
```

Also `/trace` at the `refine>` prompt for the current session. The timeline
shows, per step, the elapsed time, who acted (planner or which scout), what was
called with which input, how long it took, and a one-line reading of the result
(for a routed trip: distance, time, open road and slow-zone shares). The summary
at the end gives tokens, cost, scouts used, and time per tool. Use it to see
where a run wasted calls, why a ride came out as it did, or what a scout found
that the planner ignored.

## The harness

The harness is the code around the model: it runs the loop (the model asks
for a tool, code runs it, the result goes back), supplies every fact, and
holds the rider's rules. Constraints act on three layers:

| Layer                | What                                                                                  | Where                                                            | Can the model skip it? |
| -------------------- | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------- |
| Soft: prompt         | The method, "treat caps as hard limits"                                               | `SYSTEM` in `src/agent.ts`, server instructions, `planningGuide` | Yes                    |
| Hard: tool code      | Motorway exclusion, known route ids, repeat guard, duplicate refusal, facts from data | `src/tools/`, `src/store.ts`                                     | No                     |
| Check: verify output | Caps, motorways, repeats, rated roads, stated distance                                | `src/checks.ts` (ADR 0014)                                       | No, but only reports   |

Who runs the loop depends on the mode. In API mode our code is the harness; in
MCP mode the client (Claude Code, Codex, OpenCode) is, and agentMotoride only answers
tool calls. The tool code is the same in both, which is why a rule that must
never break goes in a tool or in `checks.ts`, never only in a prompt (ADR 0002).

### API mode: the planner session runs the loop

```mermaid
sequenceDiagram
  autonumber
  actor R as Rider
  participant P as Planner session<br/>agent.ts
  box rgba(181, 101, 29, 0.15) The LLM, remote (Anthropic API)
    participant M as Planner LLM<br/>Claude
    participant SL as Scout LLM<br/>smaller model
  end
  participant T as Tools<br/>tools/index.ts
  participant S as Scout sessions<br/>scouts.ts
  participant D as Map services
  participant C as checks.ts
  participant DB as SQLite

  R->>P: "Loop from Lille, under 250 km, Saturday 9:00"
  P->>D: setGeoAnchor(home), fail fast on a typo
  P->>DB: startRun(), every step is traced against it
  P->>P: parseLimits(rider words), maxDistanceKm 250
  P->>M: SYSTEM prompt + rider text + tool schemas (toolRunner, schema RideAnswer)
  Note over P,M: The LLM never runs code. It only answers with tool_use requests,<br/>and the planner session runs them locally.
  loop at most 40 rounds
    Note over M: LLM reads the conversation, then picks the next tools and their inputs
    M-->>P: tool_use (listSavedRoadbooks, recallArea, scoutAreas, calculateTrip, ...)
    P->>T: traced(): repeat guard, then the tool
    opt scoutAreas
      T->>S: 2-4 scout sessions in parallel
      loop each scout, at most 14 rounds
        S->>SL: scout brief + results so far
        Note over SL: Scout LLM picks roads and waypoints for its area
        SL-->>S: tool_use (recallArea, searchRoads, calculateTrip, getWeather)
        S->>T: run the tool, same hard rules
        T-->>S: tool_result
      end
      S-->>T: one candidate loop per area, with routeId
    end
    T->>D: Overpass (serialised), Valhalla, Open-Meteo
    Note over T: calculateTrip excludes motorways when the rider forbids them,<br/>whatever the LLM passed, and stores the route under its routeId
    T-->>P: tool_result
    P->>DB: trace model step and tool call
    P->>M: tool_results appended to the conversation
  end
  Note over M: LLM compares the candidates and writes the itinerary<br/>from the figures the tools returned
  M-->>P: end_turn, JSON {message, ride: {routeId, ...}}
  P->>P: routeId must be in context.routes
  P->>C: checkItinerary(route, text, limits)
  alt violation not acknowledged
    P->>M: correctionMessage, one retry
    Note over M: LLM reroutes (more tool rounds) or says the limit cannot be met
    M-->>P: fixed itinerary, or "cannot meet"
  end
  P-->>R: itinerary, then what still fails, if anything
  R->>P: /save
  P->>DB: saveRoadbook from the routed trip, duplicates refused
```

When the repeat guard keeps firing, the session stops the loop and asks for
the answer with `tool_choice: none`. A prose answer instead of the JSON gets
one `FORMAT_REMINDER`.

### MCP mode: the client runs the loop

```mermaid
sequenceDiagram
  autonumber
  actor R as Rider
  participant CC as MCP client<br/>its own LLM + loop
  participant SA as Client subagents
  participant MS as rideServer.ts
  participant T as Tools<br/>same code
  participant C as checks.ts
  participant DB as SQLite

  CC->>MS: initialize (stdio)
  MS-->>CC: server instructions, prompts, tools
  R->>CC: "Loop from Lille, under 250 km, Saturday 9:00"
  CC->>MS: planningGuide(request)
  MS-->>CC: the method to follow
  CC->>MS: listSavedRoadbooks, recallArea
  par one subagent per area (ADR 0021)
    SA->>MS: recallArea, searchRoads, calculateTrip, getWeather
    MS->>T: same hard rules: motorways, routeIds, repeat guard
    MS-->>SA: results with routeId
  end
  SA-->>CC: candidate loops
  CC->>MS: getDaylight, getWeather, getSpeedCameras, planStops, ...
  CC->>MS: checkItinerary(routeId, request, draft), asked by the instructions
  MS->>C: parseLimits + checkItinerary
  MS-->>CC: violations to fix once
  CC-->>R: itinerary in plain text, "Route: <routeId>"
  R->>CC: "Save it"
  CC->>MS: saveRoadbook(routeId)
  MS->>DB: routeId must exist, duplicates refused or asked by elicitation
```

### Who enforces what

| Guarantee                      | API mode                     | MCP mode                        |
| ------------------------------ | ---------------------------- | ------------------------------- |
| Figures come from data         | Enforced                     | Enforced                        |
| No motorway when forbidden     | Enforced                     | Enforced                        |
| Route ids must be real         | Enforced                     | Enforced                        |
| Duplicate rides refused        | Enforced                     | Enforced                        |
| Repeat-call guard              | Enforced, then answer forced | Guard note only                 |
| Planning method followed       | Asked (`SYSTEM`)             | Asked (instructions)            |
| Tool round cap                 | 40 planner, 14 per scout     | The client decides              |
| Answer matches a schema        | `RideAnswer`                 | Free text                       |
| Itinerary checked against caps | Always, one retry            | When the client calls the check |
| Steps traced                   | Model and tools              | Tools only                      |

Last checked against the code: 2026-10-30 (after 1.10.0). Update the diagrams
and this table when the planner loop, the MCP flow, a hard rule or the checks
change, and refresh the date when you re-read them against the code.

## Tools

| Tool                 | Input                                                                   | Returns                                                                                                                                                                                                                                                                                                                                                                                                        | Source                                                                                                                                                                       | Key              |
| -------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `getWeather`         | `location`, `date`, `fromHour?`, `toHour?`                              | Hourly temperature, rain probability and amount, wind, gusts, sky, plus a day summary with a `dry` flag; the cautious reading of four models (most rain, strongest gust), each hour with the spread per model, and `modelsDisagree` with a one-line `disagreement` (ADR 0060)                                                                                                                                  | [Open-Meteo](https://open-meteo.com/), `meteofrance_seamless`, `icon_seamless`, `ecmwf_ifs025` and `best_match` in one request, up to 16 days ahead                          | none             |
| `searchRoads`        | `location`, `radiusKm?` (5 to 40, default 25), `minLengthKm?`, `limit?` | Paved secondary and tertiary roads ranked by curviness, with end coordinates usable as waypoints, and named mountain passes                                                                                                                                                                                                                                                                                    | OpenStreetMap via [Overpass](https://overpass-api.de/)                                                                                                                       | none             |
| `calculateTrip`      | `waypoints`, `roundTrip?`, `avoidMotorways?`                            | Routed distance, estimated riding time and average speed per leg and in total, motorway and toll flags, open-road share and speed-limit profile (km and % at 30 or less, 31-50, above 50, untagged open road), share of riding time on roads limited to 70 or more and at an estimated 70 or more, main roads per leg, comparison with roadbooks, plain map link and navigation links with pass-through points | [Valhalla](https://valhalla1.openstreetmap.de/), motorcycle profile (`VALHALLA_URL` for an own one, ADR 0043; sends `X-Client-Id: agentmotoride`, as the public server asks) | none             |
| `getDaylight`        | `location`, `date`                                                      | Sunrise, sunset, first and last light, daylight hours, any date                                                                                                                                                                                                                                                                                                                                                | Computed locally (NOAA solar equations), timezone from Open-Meteo                                                                                                            | none             |
| `getSpeedCameras`    | `routeId`                                                               | Fixed speed cameras on or beside the routed trip: km mark, leg, limit, direction                                                                                                                                                                                                                                                                                                                               | OpenStreetMap via Overpass                                                                                                                                                   | none             |
| `planStops`          | `routeId`, `departure`, `fuelAtStartKm?`                                | The chosen fuel, pause and lunch stops with arrival times, return time with breaks, warnings, and navigation links including the stops                                                                                                                                                                                                                                                                         | Stops from OpenStreetMap, choice from the bike profile                                                                                                                       | none             |
| `findStops`          | `routeId`, `kinds?`, `radiusM?`, `limitPerKind?`                        | Fuel stations, cafés, restaurants, bakeries within a short detour, spread along the route, with opening hours when mapped                                                                                                                                                                                                                                                                                      | OpenStreetMap via Overpass                                                                                                                                                   | none             |
| `listSavedRoadbooks` | `location?`, `radiusKm?`                                                | Roadbooks near a place with ratings, notes and legs                                                                                                                                                                                                                                                                                                                                                            | local SQLite file                                                                                                                                                            | none             |
| `getTraffic`         | `waypoints`, `departAt`, `roundTrip?`                                   | Travel time, free-flow time and traffic delay for that departure                                                                                                                                                                                                                                                                                                                                               | TomTom Routing                                                                                                                                                               | `TOMTOM_API_KEY` |

Notes:

- **Curviness** is cumulative heading change per km of road. Measured
  reference points: the best roads of a flat plain near Chartres score 170 to
  290, mountain roads in the Cévennes 460 to 640. It ranks roads; it is not a
  quality rating, and it says nothing about surface condition or scenery.
- **Riding time** is the app's own estimate, see
  [Riding time and traffic](#riding-time-and-traffic). It excludes stops.
- **Locations** can be towns, streets, addresses or `"lat,lon"`. Towns are
  looked up with Open-Meteo. Anything it does not know (streets, addresses,
  misspellings) goes to Photon, then Nominatim, both on OpenStreetMap data.
  Ambiguous names resolve to the match nearest your start point, so "Die" near
  Grenoble is the town in the Drôme. The trace shows what each place resolved
  to; check it when a route looks wrong.
- **Traffic** has been exercised live with a key in the commute eval recording;
  the delay is travel time minus free-flow time, incidents reported apart.

## Riding time and traffic

Riding time is estimated per road segment: its speed limit (or the legal
default of its country and region where untagged) scaled down by how much the segment bends. A
straight road is ridden at about 95% of the limit, flowing bends at about 80%,
hairpin country at about half. Town segments are capped at 85%. Stops and
traffic are excluded.

The router's own time is kept only as an upper bound. Measured on a real loop,
it assumed about 50 km/h on roads posted at 76 on average, which made a 2h10
ride look like 2h52.

Planning relies on this road-data estimate. Traffic is the last step: once a
loop is chosen, the agent runs it through the traffic check for the planned
departure and reports the expected delay on top of the estimate. That needs
`TOMTOM_API_KEY`.

The bend factors are a heuristic, not calibrated against recorded rides. If
your real times differ consistently, adjust `bendFactor` in `src/tools/trip.ts`.

## Model, cost and benchmarking

Model and effort are set in `.env`:

| Setting       | Values                                                               | Notes                                                                                                          |
| ------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `RIDE_MODEL`  | `claude-opus-5-5` (default), `claude-sonnet-5-5`, `claude-haiku-4-5` | Roughly $4/$20, $2/$10 and $1/$5 per million input/output tokens                                               |
| `RIDE_EFFORT` | `low`, `medium`, `high` (default), `xhigh`, `max`                    | How much the model thinks and how many tool rounds it makes. Haiku ignores it and uses a fixed thinking budget |

The settings line at session start shows which model and effort are in use, and
`/usage` shows what the session has consumed so far.

Every planning session is logged to the `runs` table, whether or not the ride
was saved and whether or not it failed: model, effort, turns, model calls, tool
calls, tokens (input, cache reads, output), wall time, estimated cost, and the
resulting ride's distance, riding time, open-road share and slow-zone shares.

```bash
npm run rides -- runs          # comparison table
npm run rides -- runs --csv    # for a spreadsheet
```

A roadbook also records what its session had consumed when it was saved; it
shows as a "Planned with" line in the ride view.

To compare models fairly: use the same request and start point for each, plan
without roadbooks in the way (`--allow-repeat`, or a scratch database with
`RIDE_DB`), and clear the lookup cache between runs (`npm run rides --
clear-cache`), otherwise later runs get roads and routes for free. Compare cost
against the ride you got, not cost alone.

Cost is an estimate from list prices in `src/usage.ts`, not your invoice.

### Exporting sessions to an observability tool (OpenTelemetry)

Any logged session can be sent to Langfuse, Arize Phoenix, Jaeger, Grafana
Tempo or any OpenTelemetry backend, as traces following the GenAI semantic
conventions: one `invoke_agent` span for the planner and one per scout (under
the `scoutAreas` call that ran it), a `chat` span per model call with tokens
and finish reason, an `execute_tool` span per tool call with failures marked.

```bash
npm run rides -- otel last                     # writes exports/run-<id>.otlp.json
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 npm run rides -- otel 12
OTEL_EXPORTER_OTLP_HEADERS="x-api-key=..." npm run rides -- otel last --content
```

The endpoint and headers are the standard OpenTelemetry variables, so a
backend's own setup instructions apply as written. By default nothing
personal leaves: no prompt, answer, place or route, only structure, timings,
tokens and errors. `--content` adds prompts, answers and tool arguments and
results.

## Choosing a model: benchmark results

Short version: **use `claude-sonnet-5-5`**. Effort `medium` for speed and price,
`high` for consistency. Opus and Haiku are not worth it for this app. Local models run
through Ollama are free but not there yet: of four tried, Gemma 4 26b and
gpt-oss 20b registered an itinerary, and both missed the zone targets; see
[A local model](#a-local-model-gemma-4-12b-through-ollama).

### What was measured

One request, planned from scratch five times on 2026-10-02 with an empty ride
library, from the same start point:

> Roadtrip moto this Saturday, no rain, <250km - less than 3h, ideally 2h30,
> winding roads, avoid motorways, avoid 30 km/h roads, limit 50 km/h towns as
> much as possible, most of the time riding over 70 km/h.

| Setup                      | Cost  | Time  | Model calls | Tool calls | Ride         | Open road | 50 zones | 30 zones |
| -------------------------- | ----- | ----- | ----------- | ---------- | ------------ | --------- | -------- | -------- |
| Opus 5.5, high             | $0.40 | 272 s | 12          | 20         | 164 km, 2h44 | 77.2%     | 22.1%    | 0.8%     |
| Sonnet 5.5, high           | $0.17 | 230 s | 10          | 16         | 156 km, 2h39 | 76.3%     | 21.9%    | 1.8%     |
| Sonnet 5.5, medium (run A) | $0.08 | 37 s  | 6           | 8          | 151 km, 2h39 | 77.8%     | 19.1%    | 3.1%     |
| Sonnet 5.5, medium (run B) | $0.11 | 58 s  | 6           | 10         | 134 km, 2h24 | 66.8%     | 32.0%    | 1.2%     |
| Haiku 4.5                  | $0.12 | 342 s | 17          | 22         | 201 km, 3h24 | 72.8%     | 25.5%    | 1.7%     |

Targets were at most 20% of the distance in 50 zones and 3% in 30 zones, with a
hard limit of 3 hours of riding.

#### A local model: Gemma 4 12b through Ollama

The same request, measured on 2026-10-13 from the same start point on a
16 GB GPU (RTX 5080), with scouts on and a scratch database. Model and scout
model both `gemma4:12b`; cost is $0 (the model runs on the rider's machine) and
time depends on the hardware, so it is not comparable with the API rows.

| Setup                    | Cost | Time  | Model calls | Tool calls | Ride         | Open road | 50 zones | 30 zones |
| ------------------------ | ---- | ----- | ----------- | ---------- | ------------ | --------- | -------- | -------- |
| Gemma 4 12b, 32k context | $0   | 300 s | 50          | 47         | none         | n/a       | n/a      | n/a      |
| Gemma 4 12b, 64k context | $0   | 397 s | 41          | 37         | 146 km, 2h44 | 68.5%     | 28.4%    | 3.1%     |

Model and tool calls include the scouts' own. The 32k run was cut off, most
likely at the context limit, and returned no itinerary. The 64k run completed; its answer was valid
JSON in a code fence, which the app now reads (it was shown as text with no
ride before).

#### Four local models, same request, scouts off

Measured on 2026-10-13 and 2026-10-14 with `nix run .#bench`: one run each,
64k context (Qwen3 caps at 40k), medium effort, a scratch database and a
cleared cache before each run, same start point and request. Cost is $0. The
gpt-oss row is its run after the planner started asking once for the JSON
object and naming its fields; its first run, 2026-10-13, answered in prose and
registered no ride.

| Model       | Time  | Model calls | Tool calls | Ride           | Open road | 50 zones | 30 zones | Outcome                                       |
| ----------- | ----- | ----------- | ---------- | -------------- | --------- | -------- | -------- | --------------------------------------------- |
| Gemma 4 12b | 501 s | 21          | 25         | none           | n/a       | n/a      | n/a      | cut off at the output limit                   |
| Gemma 4 26b | 493 s | 15          | 19         | 136.7 km, 2h54 | 59.7%     | 27.0%    | 13.3%    | itinerary registered                          |
| gpt-oss 20b | 382 s | 17          | 16         | 143.6 km, 2h58 | 63.2%     | 24.5%    | 12.3%    | itinerary registered                          |
| Qwen3 14b   | 148 s | 5           | 4          | 90 km, 1h32    | 81.4%     | 17.9%    | 0.6%     | plain text, no ride; two later runs timed out |

What it shows:

- **Gemma 4 26b and gpt-oss 20b each registered an itinerary, and both missed
  the zone targets** (24 to 27% in 50 zones, 12 to 13% in 30 zones, against 20%
  and 3%). Their rides are close to each other and 2h54 to 2h58 under a 3 hour
  limit. The same 12b that completed with scouts at 64k earlier the same day
  was cut off this time, so a single run says little about it either way.
- **gpt-oss 20b needed the format fix.** Its first run answered in prose, with
  no JSON despite the instruction, and chose an 82 km loop with 43% in 50
  zones. The second answered in the schema at once once the prompt named the
  fields.
- **Qwen3 14b is not usable here.** Its one finished run routed a good trip
  (81% open road, 17.9% and 0.6% in the zones) but stopped after four tool
  calls: no weather, stops, cameras or traffic, yet its answer gave values for
  all of them, including a sunrise that differs from the tool's 08:11. Two
  later runs ended in `Request timed out` after 24 and 31 minutes, with 3 and 6
  model calls done.
- **Local runs are slower than they look.** gpt-oss 20b (14 GB) ran about 60%
  on the CPU and 40% on the GPU at 64k context on a 16 GB card.

None of the four matches Sonnet at medium (6 calls, 37 to 58 s, a ride inside
the targets in one run of two). Two of them finish a ride, free of charge, in
six to eight minutes, and both leave the 30 zone share well over its target.

### What it shows

- **Opus buys nothing here.** Sonnet at high effort produced a ride of the same
  quality for 41% of the price. The hard parts of this app (routing, speed
  limits, time estimate, duplicate detection) are done in code; the model
  orchestrates and judges, which does not need the top model.
- **Haiku is a false economy.** It is the cheapest per token, but it needed 17
  model calls, so it cost more than Sonnet at medium, was the slowest, and
  returned a 3h24 ride against a 3 hour limit.
- **Sonnet at medium is fast and cheap, but uneven.** One run gave the best ride
  of the whole benchmark, the other a poor one (32% in 50 zones). It explores
  less (8 to 10 tool calls against 16 to 20) and sometimes settles early.
- **The rides converge.** Three setups landed near 77% open road and 20 to 22%
  in 50 zones. That is most likely the ceiling of the terrain around the start
  point, not of the model: a bigger model does not find roads that are not there.
- **Where the money goes.** Each model call resends the whole conversation, so
  cost follows the number of calls and the size of tool results more than the
  final answer. Prompt caching already cuts that re-reading to a small fraction;
  thinking tokens, driven by effort, are the largest single line.

### Recommended settings

| Situation                         | `RIDE_MODEL`        | `RIDE_EFFORT` | Expect                                                          |
| --------------------------------- | ------------------- | ------------- | --------------------------------------------------------------- |
| Everyday use                      | `claude-sonnet-5-5` | `medium`      | About $0.10 and under a minute for a new ride. Check the result |
| You want it right first time      | `claude-sonnet-5-5` | `high`        | About $0.17 and 4 minutes                                       |
| Editing or questioning a roadbook | `claude-sonnet-5-5` | `medium`      | A few cents                                                     |

With `medium`, look at the open-road and 50 zone shares of the itinerary before
accepting it. When they are poor, ask for better at the `refine>` prompt ("too
many 50 zones, find a better loop"): a refinement costs a few cents, so Sonnet
at medium plus one retry is still far below a single Opus run.

Free in every setup: the start menu, viewing roadbooks, rating, `refresh`.

### Limits of this benchmark

- **Small sample.** One run per setup, two for Sonnet at medium. Models are not
  deterministic: the same setup gives a different ride and cost each time. Treat
  the table as a strong hint, not a proof.
- **One request, one region.** A mountain area, a commute or a looser request
  may rank the setups differently.
- **The stated goal was not measured.** The request asked for most of the time
  above 70 km/h. No run reports that share, and all five rides average 56 to
  60 km/h. Open-road share is the closest figure available.
- **Timing may be skewed.** The runs were minutes apart; if the lookup cache was
  not cleared between them, later runs got road searches for free. That affects
  seconds, not cost or ride quality.
- **Costs are estimates** from list prices at the time, and prices change.
- **Local runs are one run each.** The Gemma 12b rows are single runs on one
  machine, with scouts on; the Claude rows do not say whether scouts were on.
  Gemma's ride misses two targets, but one run cannot say how often. The four-model table is also one run per model; the 12b gave a ride in one run and none in another.

### Run it yourself

```bash
export RIDE_DB=data/bench.db              # separate database, your rides stay untouched

# for each setup: edit RIDE_MODEL / RIDE_EFFORT in .env, then
npm run rides -- clear-cache              # so no run inherits lookups from the previous one
npm run ride -- --once "<your usual request>"   # --once: print the itinerary and exit, no refine prompt

npm run rides -- runs                     # compare
unset RIDE_DB
```

The start point comes from `RIDE_HOME`; `--from` overrides it, and the text is
geocoded as is, so a placeholder such as `<your start>` is routed to wherever
it matches. Do not `/save` during a benchmark, and do not pass `--save-as`: a
roadbook changes what the next run sees. For a ride you want to keep, add
`--save-as "<name>"` to a normal `--once` run.
Use your own start point and your own kind of request; that is the only
benchmark that tells you what to pick. Three runs per setup give a picture, one
is an anecdote.

### Run it on a local model (Ollama)

The planner speaks the Anthropic API, so a local model needs an
Anthropic-compatible endpoint. Ollama has one.

```bash
ollama pull gemma4:12b
export ANTHROPIC_BASE_URL=http://localhost:11434
export ANTHROPIC_API_KEY=ollama            # any value; overrides the key in .env
export RIDE_MODEL=gemma4:12b
export RIDE_SCOUT_MODEL=gemma4:12b         # scouts use the same endpoint
export RIDE_SCOUTS=0                       # 1 to run scouts too (slower on one GPU)
```

With Nix, one command does the whole comparison on your Ollama models and
leaves a table, a CSV and one log per run in `data/bench-logs/`:

```bash
nix run .#bench                          # gemma4:12b, gemma4:26b, gpt-oss:20b, qwen3:14b
nix run .#bench -- gemma4:26b            # only these models (pulled if missing)
BENCH_SCOUTS=1 BENCH_RUNS=3 nix run .#bench -- gemma4:12b
```

It uses a scratch database (`data/bench-local.db`), clears the lookup cache
before every run, never touches the key in `.env`, and skips a model whose
context is under 32k. `BENCH_MIN_CTX`, `BENCH_DB`, `BENCH_EFFORT`,
`BENCH_REQUEST` and `BENCH_OLLAMA_URL` override the defaults.

- **Context window.** Ollama's default context is small and it truncates
  silently. Start the server with `OLLAMA_CONTEXT_LENGTH=65536` (a run with scouts was cut off
  at 32k and completed at 64k) and check `ollama ps`. Flash attention
  and a quantised cache (`OLLAMA_FLASH_ATTENTION=1`,
  `OLLAMA_KV_CACHE_TYPE=q8_0`) keep the memory down.
- **Structured answers.** Ollama does not enforce the answer schema; the app
  reads JSON from a code fence or surrounding prose, and `ride` given as one
  string; an answer it cannot read is shown as text with no ride.
- **Cost** shows as unknown: the model is not in the price table.
- **Settings are Anthropic's.** `RIDE_EFFORT` and the fallback beta header are
  sent as usual; Ollama 0.32 accepted them without changes.

## Several riders (ADR 0027)

One instance serves several riders. `src/tenants.ts` keeps the registry (`data/registry.db`): a random UUID, the
email, a status and the hash of a 256-bit token shown once; each rider's library is its own SQLite file at
`data/tenants/<id>/agentmotoride.db` (`src/dataDir.ts` builds the path and refuses any identifier that could make a path
of it), migrated on first use by the versioned migrations. `src/admin.ts` (`npm run admin`, `nix run .#admin`) adds,
lists, removes, suspends, re-keys and backs up. `RIDE_TENANT=<id>` points the terminal and the stdio server at a rider's
library; with nothing set the single library is used as before.

`src/rideServer.ts` is the MCP server as a function of a library (`createRideServer(store)`): what was the process's state
(routes of a session, preferences, start point) is now a variable of the call, so `src/mcp.ts` holds one for the
terminal's stdio client and `src/server.ts` (`npm run serve`) holds one per rider's MCP session, over HTTP with the
Streamable HTTP transport. Each request runs in a rider's context (`src/requestContext.ts`, an AsyncLocalStorage): the
start-point anchor, the place-name cache and the folder files are confined to are that rider's, and `inRoot` refuses any
path that leaves it (exports go to `exports/` in the rider's folder). A session is reachable only with its rider's token,
the registry is asked on every request so a suspended rider is shut out at once, and sessions, requests and bodies are
limited.

It ships as one container image (`Dockerfile`: Node 24, production dependencies only, an ordinary user, the data in a
volume at `/data`, a health check) with `deploy/docker-compose.yml` and a `Caddyfile` for HTTPS that expose only `/mcp` and
`/health`, and a NixOS module (`nix/modules/nixos-server.nix`) that runs the same image, Caddy, an
`agent-motoride-admin` command and a nightly backup. `.github/workflows/image.yml` builds and starts the image in every pull
request that can break it; `release.yml` publishes it to GHCR on a release.
`src/live.ts` is the relay of live ride sharing (ADR 0028, spec `live-sharing`): channels in memory, each with a rider (a
tenant), at most 720 encrypted updates, a 2 KiB limit, one update every 2 seconds, removed 12 hours after the last one or on the
rider's say (an ended ride stays 30 minutes). The server holds ciphertext only: the phone encrypts with AES-256-GCM, the key
is in the follower's link fragment, and `assets/follow/follow.js` decrypts in the browser (WebCrypto) and draws with MapLibre
on OpenFreeMap; the page is served with a strict content security policy. The same script runs under Node in the tests,
where a phone's encryption is reproduced and read back. `src/traffic.ts` is the phone's traffic (ADR 0030, spec `traffic`):
`POST /traffic` takes up to eight points, rounds them to about a kilometre, asks the provider the host chose with `TRAFFIC_PROVIDER` (`open-data` by default, ADR 0042: the speeds of the French national-road stations, read every five minutes for all riders; `tomtom-flow` is TomTom's Flow Segment Data with the
host's key, one request per cell, never kept for other riders, at most `TRAFFIC_MAX_PER_DAY` a day, ADR 0041) and answers a
level per point; `/health` says whether the server has a provider. Not yet: uploading files (a route to import, a track to review),
the roadbook feed and ride return for the app, and the app's "Share my ride" button.

## Road memory

`src/memory.ts`, ADR 0020. A `memory` table and an FTS5 index in the library's
SQLite file, derived from what is stored: rides and rated legs, rated road
stretches, scout verdicts from the traces (area, date, found, open-road and
50-zone shares, verdict, placed at the middle of the loop without the start),
and the winding roads of each road search (ref, curviness, length, end
coordinates). Rides and ratings are rebuilt on every catch-up; traces are read
from a watermark, so each step is read once.

`recallArea` resolves a place, catches up, and returns the items within a
radius (a degree box narrows the scan, the exact distance decides) plus, with
words, the best BM25 matches anywhere. Words are quoted one by one, so the
rider's text is never read as FTS syntax. No embeddings: the corpus is small
and structured; the retrieval sits behind one function if a semantic layer is
ever needed. The planner and the scouts are told to consult it before
scouting or searching roads.

## Library schema and migrations

The schema is versioned (ADR 0022). `src/migrations.ts` lists numbered steps;
`PRAGMA user_version` in the file says which have run. On open, each pending
step runs in `BEGIN IMMEDIATE ... COMMIT` together with its version bump, so
it applies completely or not at all; a step that rebuilds tables runs with
foreign keys off and a `PRAGMA foreign_key_check` before committing. Before
the first pending step, the file is copied with `VACUUM INTO` to
`<file>.bak-v<from>`. A library at a version above the last step is refused
untouched, and a busy timeout makes a second process (CLI and MCP server)
wait for a migration in progress. Step 1 is the schema as it stood before
versioning, written with `IF NOT EXISTS` so older libraries pass through it.
A released step is never edited: changes go in a new step, with a test that
builds a library at the previous version and migrates it.

Size: a few MB for a rider's first weeks, most of it the lookup cache, whose
entries expire (roads 30 days, weather an hour) and are dropped when the
terminal app or the MCP server starts; traces grow by tens of KB per session
and are kept, since the road memory learns from them. `rides tidy` drops
expired lookups, folds the journal into the file and compacts it with
`VACUUM`; it lists backups and old libraries next to it without deleting
them. SQLite itself is far from any limit at this scale.

Step 2 splits saved rides into roadbooks and rides (ADR 0023). `roadbooks`
holds the design with the same ids as before (waypoints, route line, figures,
cameras and stop candidates in `route_extras`, ratings), `legs` its legs, and
`roadbook_versions` the versions kept on each edit. `rides` holds a roadbook
on a day: date (or none yet), departure, start, status (planned, ridden,
cancelled), the day-bound extras (daylight, forecast, stop plan, conditions)
and later the track and the day's rating. Notes point to both; road ratings
and runs to the roadbook. Until the commands know both levels, `Store` shows a
roadbook with its current ride (the next planned, else the latest planned, else
the latest) as one saved ride, as before.

A change saved on a roadbook goes through `Store.reviseRoadbook`: the design
(waypoints, legs, route line, figures, itinerary) is replaced in place, the
previous one stored as a JSON snapshot in `roadbook_versions` with the change
that replaced it, `version` incremented, route-bound extras cleared to be
gathered again, and planned rides moved to the new version with `stale` set.
Where a roadbook starts is read from its first leg (`src/start.ts`): its
coordinates for lookups, its town for labels, so a loop saved in a session at
home but starting in Thuin is located and labelled in Thuin. A ride's own
`rating` (`rides.rating`) is read by nothing that plans: only roadbook, leg and
road ratings feed the rated-roads check and the memory.

`ratedRoads` (`src/session.ts`) resolves them cell by cell (ADR 0024): a road
rating (level 3) over a leg (2) over a roadbook rated 4-5 (1), then the most
recent `rated_at` or `created_at`. A roadbook rated 0-1 marks no road; with
`scope: "roads"` its legs are rated with it (`rateRoadbook`, `src/library.ts`),
with `"loop"` it feeds `dislikedOf` instead: a candidate sharing 50% or more of
its cells (below the 70% of a duplicate) gets the `LIKE A LOOP THE RIDER
DISLIKED` verdict and a `disliked loop` violation. Migration step 3 dated the
existing ratings and copied each roadbook's 0-1 onto its unrated legs, since
those were given when they meant the roads.

Leg ratings of the replaced legs are first copied to `road_ratings` with the
leg's cells, so the rated-roads check and the memory keep them. Restoring a
version is itself a revision, so nothing is ever lost.

A ride references its version (`rides.roadbook_version`). A change moves only
planned rides dated today or later (or undated); rides done or past keep theirs.
`Store.rideView` builds a ride on an earlier version from that version's
snapshot (route, legs, figures, route-bound extras) with the ride's own day
data, and the rides list reads that version's figures; the review places each
note on the version of the ride it was left on, and compares a track with the
version of its day's ride. Versions are never changed, only added, so what a
ride references stays as it was.

## Lookup cache

Tool results are cached in the same file so repeated planning does not hit the
public servers again:

| Lookup                             | Kept for | Why                                                          |
| ---------------------------------- | -------- | ------------------------------------------------------------ |
| Road search                        | 30 days  | Roads rarely change, and this is the slowest call            |
| Routed trip                        | 7 days   | Stable, but closures and map edits happen                    |
| Fixed cameras, stops along a route | 30 days  | Keyed by the route line, so a refresh or a replan is instant |
| Daylight                           | 1 year   | Astronomy does not change                                    |
| Place names for coordinates        | 1 year   | Neither do village names                                     |
| Weather                            | 1 hour   | Only to avoid repeat calls within one session                |
| Traffic                            | never    | Must be live                                                 |

A cached lookup shows as `(from cache)` in the trace. `npm run rides --
clear-cache` empties it.

## The capability catalogue

`src/capabilities.ts` lists everything a rider can do, by moment: what it does,
what to say, the terminal commands, the Claude Code shortcut and the MCP tools
behind it. The MCP `help` prompt and `capabilities` tool, `rides help`, the
guide's "Everything you can do" page and the site's list are rendered from it
(`npm run docs:reference` writes the page and the site list; `--check` fails
in CI when either is stale). `test/capabilities.test.ts` lists the server's
tools and prompts through an MCP client and parses the `rides` and `refine>`
help, and fails when any of them is missing from the catalogue: a feature
cannot ship without being discoverable.

## MCP server: tools and prompts

Every tool declares an `outputSchema` and returns `structuredContent` that matches it, with the same object as JSON (or the readable text, for prose tools) in the text block: a client that exposes tools as a typed API (code mode) reads fields instead of parsing text, and the SDK checks each result against its schema ([ADR 0062](adr/0062-tools-return-typed-results.md)). Shared tools keep their schema in `src/tools/outputSchemas.ts`, the others in `src/rideOutputSchemas.ts`; a test runs every tool offline and validates its real result.

| Tool                                                                             | Purpose                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rideSettings`                                                                   | Show or set the start point, motorway permission, slow-zone targets, repeat allowance. Required before anything else unless `RIDE_HOME` is set                                                                             |
| `listSavedRoadbooks`, `getWeather`, `searchRoads`, `calculateTrip`, `getTraffic` | The planner's tools, unchanged                                                                                                                                                                                             |
| `scoutAreas`                                                                     | Parallel scouts. They are model sessions of their own, so they need `ANTHROPIC_API_KEY` and bill it; `RIDE_SCOUTS=0` turns them off and the client's model explores by itself                                              |
| `saveRoadbook`                                                                   | Save an itinerary to the library, from a route id of this session                                                                                                                                                          |
| `exportGpx`                                                                      | GPX file from a route id or a roadbook                                                                                                                                                                                     |
| `showRoadbook`                                                                   | Full view of one roadbook, as in the CLI: road mix, daylight, cameras, stops, legs, itinerary                                                                                                                              |
| `restoreRoadbook`, `copyRoadbook`                                                | An earlier version back (the current one kept), or a separate variant                                                                                                                                                      |
| `cancelRide`                                                                     | A planned ride kept, marked cancelled                                                                                                                                                                                      |
| `deleteRide`, `deleteRoadbook`                                                   | Destructive, after the rider confirms (dialog, else a second call with `confirm`); road ratings stay                                                                                                                       |
| `planRide`                                                                       | A ride from a roadbook on a day: added or updated, day data gathered, briefing and links; no copy                                                                                                                          |
| `rideBriefing`                                                                   | Ride-day briefing: weather now, daylight, traffic, stops checked against opening hours, go or no-go                                                                                                                        |
| `planningGuide`                                                                  | The planning guidance as text, fetched before any new ride asked in plain words, in every client (the plan-ride prompt carries the same text)                                                                              |
| `refreshRoadbook`                                                                | Same as `npm run rides -- refresh`: recompute figures, weather, cameras, stops and stop plan, no replanning; `stopsOnly` rebuilds just the stop plan                                                                       |
| `exportMarkdown`                                                                 | The ride's standard Markdown document, written to a file                                                                                                                                                                   |
| `listRoadbooks`                                                                  | Roadbooks, newest first, 20 per page (`page`), with ride count and next date                                                                                                                                               |
| `listRides`                                                                      | Rides by date, latest first, undated last, 20 per page (`page`)                                                                                                                                                            |
| `importRoute`                                                                    | A GPX or KML file turned into a routed trip with a route id, its fidelity to the file and the waypoints used                                                                                                               |
| `checkItinerary`                                                                 | Code check of an itinerary before it is presented: caps, motorways, repeats, rated roads, stated distance; slow-zone targets exceeded come back as notes to say                                                            |
| `addRideNote`                                                                    | During a ride: a note about the last minutes, placed on the road after the ride                                                                                                                                            |
| `listRecordedRides`, `getRecordedRide`, `exportRecordedRideGpx`                  | Read uploaded recordings from the rider's tenant store, without a roadbook. Full-track sensor extrema, separate GPS-path lean reanalysis and sample pages, or original GPX text in bounded chunks (not server file paths). |
| `reviewRecordedRide`                                                             | Compare an uploaded recording against its roadbook's guessed limits, and store the rider's confirmed corrections.                                                                                                          |
| `reviewRide`                                                                     | After a ride: notes placed on the recorded track (or the plan), detours, pace, proposed ratings; with `decisions`, stores the confirmed road ratings                                                                       |
| `rateStretch`, `listRatedRoads`, `deleteStretchRating`                           | A stretch rated from its two ends (routed without motorways, stored as a road rating, no roadbook; under 300 m or over 60 km refused); the ratings that steer plans; removing one after confirmation                       |
| `getDaylight`, `getSpeedCameras`, `findStops`                                    | Daylight, fixed cameras and stops along a routed trip, as in the CLI                                                                                                                                                       |
| `checkConditions`                                                                | Crosswind and low sun along a routed trip                                                                                                                                                                                  |
| prompts                                                                          | Slash commands in Claude Code, see below                                                                                                                                                                                   |

| Slash command                                     | Does                                                        |
| ------------------------------------------------- | ----------------------------------------------------------- |
| `/mcp__ride__plan-ride <request>`                 | Plan a new leisure ride with the full planning instructions |
| `/mcp__ride__commute <destination> <when> [from]` | Practical trip, motorways permitted, traffic checked        |
| `/mcp__ride__edit-roadbook <id\|name> <change>`   | Load a roadbook and apply a change, or ask about it         |
| `/mcp__ride__save-roadbook [name]`                | Save the itinerary on the table                             |
| `/mcp__ride__export-gpx [id\|name]`               | GPX file of the current or a roadbook                       |
| `/mcp__ride__show-roadbook <id\|name>`            | Everything stored about one ride                            |
| `/mcp__ride__today [id\|name]`                    | Ride-day briefing with a go or no-go                        |
| `/mcp__ride__refresh <id\|name>`                  | Recompute a ride without changing it                        |
| `/mcp__ride__export-md <id\|name> [file]`         | Markdown document of a ride, written and shown              |
| `/mcp__ride__list-roadbooks [page]`               | Roadbooks, 20 per page                                      |
| `/mcp__ride__list-rides [page]`                   | Rides by date, 20 per page                                  |
| `/mcp__ride__note <text>`                         | During the ride: a note about the last 10 minutes           |
| `/mcp__ride__review [gpxPath] [ride]`             | After the ride: place the notes, confirm the ratings        |
| `/mcp__ride__help`                                | What the server can do, no tool call                        |

Every tool call is traced like a built-in session: `npm run rides -- runs` shows
an `mcp-client` run, `npm run rides -- trace <id>` replays it. In those rows the
request is the text given to `plan-ride`, the ride figures come from the saved
ride (else the last routed trip), and tokens and cost are the scouts' only: the
client's model is not visible to the server, so its own tokens are not counted.

## Differences from the built-in planner

- **The client's model plans.** Quality and cost follow that model and its
  settings, not `RIDE_MODEL`.
- **The final answer is not schema-validated.** `saveRoadbook` takes the route id
  explicitly instead, and refuses an id that was not routed in the session.
- **Settings live for the server's lifetime.** One server process is one
  session: routed trips, start point and preferences persist across prompts
  until the client restarts it.
- **Logging goes to stderr.** Standard output carries the protocol.

## Reloading after a change

An MCP client starts this server as a child process when its session starts
and keeps it until the session ends. A change to the server code, to any
module it imports, or to `.env` therefore needs a new session of the client.
In Claude Code that means a **full quit and relaunch**: the `/mcp` reconnect
action restarts remote servers only, not local ones (an open limitation at the
time of writing). To confirm the new code is running:

```bash
npm run rides -- runs | grep mcp-client     # a new row with a fresh time = new process
```

Each server start creates a run row before any tool is called, so no new row
means the old process is still serving. Routed trips and settings of the old
process are gone after a restart; roadbooks, cache and traces are on disk and
survive.

The `plan-ride` prompt is fetched on every use, but a conversation that already
contains old answers keeps imitating them: start a fresh conversation after a
prompt change.

`npm run mcp:smoke` drives the server through a client without any model, as a
check that it starts and answers. `node scripts/mcp-prompt.ts "<request>"`
prints the `plan-ride` prompt exactly as the server serves it.

## Scripts

| Command                                  | What it does                                                                                                                       |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `npm run ride -- ...`                    | Run the agent                                                                                                                      |
| `npm run rides -- ...`                   | Roadbooks, rides, plan a ride, show, rate, export, replay, delete                                                                  |
| `npm run mcp`                            | MCP server on stdio, for Claude Code, Codex, OpenCode or another MCP client                                                        |
| `npm run mcp:smoke`                      | Protocol-level check of the MCP server, no model involved                                                                          |
| `npm run codex:register`                 | Register the server in Codex CLI's user config (once per machine)                                                                  |
| `node scripts/mcp-prompt.ts "<request>"` | Print the `plan-ride` prompt exactly as the server serves it                                                                       |
| `npm run smoke`                          | Call each tool once against the live APIs, without calling Claude. Use it to check connectivity and keys                           |
| `npm run check`                          | Environment check for both modes: credentials, model, start point, every data service, database state. No model call               |
| `npm test`                               | Unit tests: opening hours, stop planning, map links, geometry, store, and the planner against fake services (no network, no model) |
| `npm run typecheck`                      | Type-check with `tsc --noEmit`                                                                                                     |
| `npm run lint`, `npm run lint:fix`       | ESLint                                                                                                                             |
| `npm run format`, `npm run format:check` | Prettier                                                                                                                           |
| `npm run quality`                        | Typecheck, lint, format check and tests with coverage thresholds: the CI gate                                                      |
| `npm run test:coverage`                  | Tests plus a coverage report; fails below 80% lines, 80% functions, 65% branches                                                   |

## Project layout

```
src/
  index.ts          CLI entry point, flags, refine prompt and its commands
  rides.ts          Library management command (list, show, rate, delete)
  agent.ts          System prompt, planner session, tool runner loop
  model.ts          Model and effort settings, per-model request parameters
  schema.ts         Schemas of the planner's final answer and of a scout report
  scouts.ts         Parallel scouts: one small session per candidate area
  mcp.ts            MCP server exposing the tools, saving, export and the planning prompt
  trace.ts          Replay of a session from the trace table
  session.ts        Per-session state: routed trips, duplicate comparison, usage, trace
  store.ts          SQLite storage: rides, legs, lookup cache
  migrations.ts     versioned schema steps, applied once each after a backup
  library.ts        Saving the current ride, formatting roadbooks
  geometry.ts       Route decoding and the grid used to compare routes
  gpx.ts            GPX export of a ride
  share.ts          QR codes and the local web page for the phone
  markdown.ts       Markdown document of a ride
  maps.ts           Navigation links with pass-through points, split per link budget
  profile.ts        Bike profile (range, reserve, pause, lunch)
  stops.ts          Stop planning from the profile and the candidates along the route
  hours.ts          Reader of OpenStreetMap opening_hours tags
  conditions.ts     Crosswind and low-sun checks along a route, solar position
  briefing.ts       Ride-day briefing
  planRide.ts       A ride from a roadbook on a day: the sentence, the day and time, no model call
  housekeeping.ts   Questions before a delete, a ride by roadbook and day, tidy and the files next to the library
  check.ts          Environment check (npm run check)
  preferences.ts    Rider preferences and their defaults
  usage.ts          Per-session token and time accounting, cost estimate
  http.ts           fetch wrapper with timeout and error text
  tools/
    index.ts        Tool schemas and descriptions shown to the model
    geo.ts          Geocoding, distance and bearing helpers
    weather.ts      getWeather, getDaylight
    roads.ts        searchRoads
    trip.ts         calculateTrip
    along.ts        Speed cameras and stops along a routed trip
    traffic.ts      getTraffic
test/
  *.test.ts         Unit tests (node --test), with fake services under test/helpers
scripts/
  smoke.ts          Live check of every tool
  mcp-smoke.ts      Protocol-level check of the MCP server
  mcp-prompt.ts     Prints the plan-ride prompt as served
  codex-register.ts Registers the server in Codex CLI's config
```

The tool implementations are plain async functions with no SDK dependency.
Only `src/tools/index.ts` and `src/agent.ts` touch the Anthropic SDK, which
keeps a later port to Rust or Java, or a second provider, contained.

### Adding a tool

1. Write an async function in `src/tools/<name>.ts` that takes one input object
   and returns JSON-serialisable data. Throw an `Error` with a useful message on
   failure; the runner passes it to the model as an error result.
2. Register it in `src/tools/index.ts` with `betaZodTool`: a name, a Zod input
   schema, and a description that says when to use it.
3. Add a line to `scripts/smoke.ts`.

## Project conventions

|                     |                                                                                                                                                                                                                                                                             |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Quality gate        | `npm run quality`: typecheck, lint, format check, unit tests. Runs in CI on every pull request                                                                                                                                                                              |
| Formatting and lint | ESLint (`eslint.config.js`) and Prettier (`.prettierrc.json`); `npm run lint:fix` and `npm run format`                                                                                                                                                                      |
| TypeScript          | 7 (native compiler) for `tsc`; 6 as the API package for ESLint and editors, per the TypeScript 7 side-by-side guidance                                                                                                                                                      |
| Commits             | Conventional Commits with the full type set (`feat`, `fix`, `perf`, `refactor`, `docs`, `test`, `build`, `ci`, `chore`, `style`, `revert`) and kebab-case scopes, enforced by a commit-msg hook and in CI; rules and examples in `CONTRIBUTING.md`. Agents read `AGENTS.md` |
| Hooks               | installed by `npm install`: lint-staged on pre-commit, commitlint on commit-msg                                                                                                                                                                                             |
| Releases            | release-please maintains a release PR with changelog and version; merging it tags the release                                                                                                                                                                               |
| Dependencies        | Dependabot, weekly, grouped dev tooling                                                                                                                                                                                                                                     |
| Specs               | `openspec/`, updated before behaviour changes                                                                                                                                                                                                                               |
| Contributing        | `CONTRIBUTING.md`; security notes in `SECURITY.md`; MIT licence                                                                                                                                                                                                             |
