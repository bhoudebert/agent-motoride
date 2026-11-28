import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { stopCandidatesFor } from "../library.ts";
import { pinnedMapsLinks } from "../maps.ts";
import { scoutAreas } from "../scouts.ts";
import { nextRouteId, type RideContext, ratedOverlap, registerRoute, savedRideOverlap } from "../session.ts";
import { analyseConditions, windAlong } from "../conditions.ts";
import { Memory, recall } from "../memory.ts";
import { importRoute, readRouteFile } from "../routeImport.ts";
import { locateStops, planStops } from "../stops.ts";
import { joinInFlight, type StopKind, speedCamerasAlong, stopsAlong } from "./along.ts";
import { fmtCoords, haversineKm, resolvePoint } from "./geo.ts";
import { searchRoads } from "./roads.ts";
import {
  calculateTripOutput,
  checkConditionsOutput,
  findStopsOutput,
  getDaylightOutput,
  getSpeedCamerasOutput,
  getTrafficOutput,
  getWeatherOutput,
  importRouteOutput,
  listSavedRoadbooksOutput,
  planStopsOutput,
  recallAreaOutput,
  scoutAreasOutput,
  searchRoadsOutput,
} from "./outputSchemas.ts";
import { getTraffic } from "./traffic.ts";
import { type CalculateTripInput, computeTrip, overviewWhenSplit, type TripComputation } from "./trip.ts";
import { getDaylight, getWeather, utcOffsetSecondsOn } from "./weather.ts";

// Bump when the shape of cached tool results changes, so stale entries are ignored.
const CACHE_VERSION = 6;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// Roads rarely change; routes can (closures, map edits); forecasts move by the hour.
const TTL = {
  searchRoads: 30 * DAY,
  calculateTrip: 7 * DAY,
  getWeather: HOUR,
  getSpeedCameras: 30 * DAY,
  findStops: 30 * DAY,
  getDaylight: 365 * DAY,
};

/** JSON with sorted keys, so equal inputs always give the same cache key. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

const location = z
  .string()
  .describe(
    'Town ("Florac", "Vannes, France"), street or address ("Avenue de Bretagne, Lille"), or "lat,lon" coordinates',
  );
const waypoints = z
  .array(location)
  .min(1)
  .max(10)
  .describe(
    'Ordered stops, each a town, a street or address, or "lat,lon". First one is the start. At most 10 locations in all: a round trip\'s return to the start counts as one.',
  );

/** From this many identical calls in one scope, the earlier result is returned instead of calling again. */
const REPEAT_LIMIT = 3;
/**
 * Pure lookups, where an identical call can only return the same data. Not
 * calculateTrip (each call registers a fresh route id the answer may name),
 * planStops (stores the plan) or scoutAreas (starts sessions).
 */
const REPEAT_GUARDED = new Set([
  "listSavedRoadbooks",
  "getWeather",
  "getDaylight",
  "getTraffic",
  "searchRoads",
  "getSpeedCameras",
  "findStops",
  "checkConditions",
]);

/**
 * Log each call to stderr and to the trace, and return the result to the model as JSON.
 * A model can get stuck calling the same tool with the same input (an eval
 * caught 40 identical getDaylight calls in a row): from the third identical
 * call, the earlier result comes back with a note instead of a new lookup.
 */
function traced<I, O>(context: RideContext, scope: string, name: string, fn: (input: I) => Promise<O>) {
  return async (input: I): Promise<string> => {
    const started = Date.now();
    const tag = scope === "main" ? "" : `[${scope}] `;
    process.stderr.write(`\x1b[2m  -> ${tag}${name}(${JSON.stringify(input)})\x1b[0m\n`);
    const callKey = `${scope}|${name}|${stableJson(input)}`;
    context.calls ??= new Map();
    const seen = context.calls.get(callKey);
    if (seen) seen.count++;
    if (seen && seen.count >= REPEAT_LIMIT && REPEAT_GUARDED.has(name)) {
      // The earlier result keeps its shape (the tool's outputSchema still holds); the repeat notice rides beside it, under a key of its own so a tool's own `note` survives.
      const result = JSON.stringify({
        ...(JSON.parse(seen.result) as Record<string, unknown>),
        repeatedCall: seen.count,
        repeatNote: `You already called ${name} with exactly this input ${seen.count - 1} times; the result has not changed and is repeated here. Use it and move on: do not call ${name} with this input again.`,
      });
      context.repeatsInARow ??= new Map();
      context.repeatsInARow.set(scope, (context.repeatsInARow.get(scope) ?? 0) + 1);
      context.trace({ scope, kind: "tool", name, ms: 0, payload: { input, repeated: seen.count } });
      return result;
    }
    context.repeatsInARow?.set(scope, 0);
    try {
      const output = await fn(input);
      const result = JSON.stringify(output);
      if (seen) seen.result = result;
      else context.calls.set(callKey, { count: 1, result });
      process.stderr.write(`\x1b[2m     ${tag}ok, ${Date.now() - started} ms\x1b[0m\n`);
      context.trace({ scope, kind: "tool", name, ms: Date.now() - started, payload: { input, output } });
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`\x1b[2m     ${tag}failed: ${message}\x1b[0m\n`);
      context.trace({ scope, kind: "tool", name, ms: Date.now() - started, payload: { input, error: message } });
      throw error; // the tool runner reports it to the model as an is_error result
    }
  };
}

/** A tool as both the API runner and the MCP server see it: schema plus implementation. */
export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: z.ZodType;
  /** Shape of the JSON object `run` returns: sent to MCP clients as outputSchema, and checked against every real result by the tests. */
  outputSchema: z.ZodObject;
  /** The four MCP hints, under MCP's own name, written out on each tool so they read the same in the source and on the wire. */
  annotations: ToolHints;
  // Method syntax on purpose: each definition's run takes its own input type,
  // and method parameters are checked bivariantly, so the list can mix them.
  run(input: unknown): Promise<string>;
}

/** MCP tool hints, all four explicit. */
export interface ToolHints {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface ToolOptions {
  /** Trace scope: "main" for the planner, "scout:<area>" for a scout. */
  scope?: string;
  /** Give the planner the scoutAreas tool. Scouts never get it. */
  scouts?: boolean;
  /** Restrict to these tool names. */
  only?: string[];
}

/** Tools for the API tool runner. */
export function createTools(context: RideContext, options: ToolOptions = {}) {
  // MCP annotations mean nothing to the API tool runner: they are not sent there.
  // Nor is outputSchema: the runner hands the model the result as text.
  return createToolDefinitions(context, options).map(
    ({ annotations: _annotations, outputSchema: _outputSchema, ...definition }) => betaZodTool(definition),
  );
}

/** Build the tool set. Rider preferences are enforced here, not left to the model. */
export function createToolDefinitions(context: RideContext, options: ToolOptions = {}): ToolDefinition[] {
  const { store } = context;
  const scope = options.scope ?? "main";
  const trace = <I, O>(name: string, fn: (input: I) => Promise<O>) => traced<I, O>(context, scope, name, fn);
  // The rider can switch motorways on or off during a session, so the rule is
  // read from the context at each call and reported back in every result,
  // rather than written into the (fixed) tool descriptions.
  const mayUseMotorways = (requested: boolean | undefined) =>
    !context.preferences.avoidMotorways && requested === false;

  /** Serve a tool result from the SQLite cache when a fresh one exists. */
  function cached<I, O>(
    tool: keyof typeof TTL,
    fn: (input: I) => Promise<O>,
    keep: (output: O) => boolean = () => true,
  ) {
    return async (input: I): Promise<O> => {
      // Place names resolve relative to the start point, so it is part of the key.
      const key = `${tool}@${CACHE_VERSION}|${fmtCoords(context.home)}|${stableJson(input)}`;
      const hit = store.cacheGet<O>(key);
      if (hit !== undefined) {
        process.stderr.write("\x1b[2m     (from cache)\x1b[0m\n");
        return hit;
      }
      const output = await fn(input);
      if (keep(output)) store.cacheSet(key, tool, output, TTL[tool]);
      return output;
    };
  }

  const cachedTrip = cached<CalculateTripInput, TripComputation>("calculateTrip", computeTrip, (trip) => trip.complete);

  /** Cache lookups made along a route by the route's geometry, which outlives the session's route ids. */
  async function cachedAlong<O>(label: string, shapes: string[], fn: () => Promise<O>): Promise<O> {
    const tool = label.split("|")[0] as keyof typeof TTL;
    const key = `${label}@${CACHE_VERSION}|${shapes.join("").length}:${shapes.map((s) => s.slice(0, 24) + s.slice(-24)).join("|")}`;
    const hit = store.cacheGet<O>(key);
    if (hit !== undefined) {
      process.stderr.write("\x1b[2m     (from cache)\x1b[0m\n");
      return hit;
    }
    return joinInFlight(key, async () => {
      const output = await fn();
      store.cacheSet(key, tool, output, TTL[tool]);
      return output;
    });
  }

  const tools: ToolDefinition[] = [
    {
      name: "listSavedRoadbooks",
      outputSchema: listSavedRoadbooksOutput,
      // Reads the local library only.
      // Reads the local library only.
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description:
        "The rider's library of saved rides near a place, with rating (1-5, null if not ridden yet), notes, waypoints and legs. Each leg has coordinates usable directly as calculateTrip waypoints, its main roads, and its own rating when the rider gave one. roadRatings are stretches the rider rated after riding them. Call it once at the start: legs and stretches rated 4-5 are proven building blocks, those rated 0-1 are roads to stay away from, and anything already saved is ground the rider has covered.",
      inputSchema: z.object({
        location: location.optional().describe("Centre of the search, default the rider's start point"),
        radiusKm: z.number().min(10).max(500).optional().describe("Default 150"),
      }),
      run: trace("listSavedRoadbooks", async (input: { location?: string; radiusKm?: number }) => {
        const centre = input.location ? await resolvePoint(input.location) : context.home;
        const radiusKm = input.radiusKm ?? 150;
        const rides = store
          .listRides()
          .filter((ride) => haversineKm(centre, { lat: ride.centerLat, lon: ride.centerLon }) <= radiusKm)
          .slice(-25)
          .map((ride) => ({
            roadbookId: ride.id,
            name: ride.name,
            derivedFromRoadbookId: ride.parentId,
            rideDate: ride.rideDate,
            distanceKm: ride.distanceKm,
            ridingMinutes: ride.ridingMinutes,
            rating: ride.rating,
            notes: ride.notes,
            waypoints: ride.waypoints,
            roundTrip: ride.roundTrip,
            // Gathered at save or refresh; absent on rides saved before that existed.
            daylight: ride.extras?.daylight ?? null,
            fixedCameras: ride.extras?.cameras.length ?? null,
            stops: ride.extras
              ? Object.fromEntries(
                  Object.entries(ride.extras.stops).map(([k, v]) => [
                    k,
                    v.map((s) => `${s.name} (km ${s.kmAlongRoute})`),
                  ]),
                )
              : null,
            legs: ride.legs.map((leg) => ({
              leg: leg.seq,
              from: leg.from,
              to: leg.to,
              fromCoords: leg.fromCoords,
              toCoords: leg.toCoords,
              distanceKm: leg.distanceKm,
              mainRoads: leg.mainRoads,
              rating: leg.rating,
              notes: leg.notes,
            })),
          }));
        // Stretches rated after riding them, from the rider's notes: 0-1 avoid, 4-5 seek out.
        const roadRatings = store
          .listRoadRatings()
          .map((r) => ({ road: r.road, rating: r.rating, why: r.reason, approximate: r.approximate }));
        return { centre: centre.label, radiusKm, count: rides.length, roadbooks: rides, roadRatings };
      }),
    },
    {
      name: "recallArea",
      outputSchema: recallAreaOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description:
        "What the app already knows around a place, from earlier sessions: saved rides with their ratings, stretches the rider loved (4-5) or avoids (0-1) with their two ends (fromCoords, toCoords: route through a loved one when it fits), areas scouts already visited with their verdict, open-road share and age in days, and known winding roads with curviness and from/to coordinates usable directly as calculateTrip waypoints. With words (query), also the best matches anywhere, e.g. a road ref or a village. Call it before scouting or searching roads in a region: do not scout again an area recently found poor without a reason, and route known winding roads directly instead of a new road search. Weather is never remembered.",
      inputSchema: z.object({
        location: location.describe("Centre of the region, e.g. the start point or a candidate area"),
        radiusKm: z.number().min(5).max(150).optional().describe("Default 40"),
        query: z.string().optional().describe("Words to look for anywhere: a road, a village, cobbles..."),
      }),
      run: trace("recallArea", async (input: { location: string; radiusKm?: number; query?: string }) => {
        const centre =
          input.location.trim().toLowerCase() === context.home.label.toLowerCase()
            ? context.home
            : await resolvePoint(input.location);
        return {
          centre: centre.label,
          ...recall(new Memory(store), centre, { radiusKm: input.radiusKm, query: input.query }),
        };
      }),
    },
    {
      name: "getWeather",
      outputSchema: getWeatherOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description:
        "Hourly weather forecast for one place on one day (up to 16 days ahead): temperature, rain probability and amount, wind, gusts, sky. Read from several forecast models at once: every figure is the most cautious one (most rain, strongest gust), each hour lists the rain and gust of every model, and summary.disagreement says when the models disagree; mention it to the rider. Call it for the start point and for several points along a candidate route, covering the hours the rider would actually be there.",
      inputSchema: z.object({
        location,
        date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .describe("Day to forecast, YYYY-MM-DD"),
        fromHour: z.number().int().min(0).max(23).optional().describe("First local hour to include, default 8"),
        toHour: z.number().int().min(0).max(23).optional().describe("Last local hour to include, default 20"),
      }),
      run: trace("getWeather", cached("getWeather", getWeather)),
    },
    {
      name: "searchRoads",
      outputSchema: searchRoadsOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description:
        "Find winding paved secondary/tertiary roads and mountain passes around a place, from OpenStreetMap. Roads are ranked by curvinessDegPerKm (cumulative heading change per km: under 200 mostly straight, 200-400 flowing bends, over 400 properly twisty mountain road); areaMedianCurviness tells you how twisty the area is overall. Each road comes with `from`/`to` coordinates usable as waypoints in calculateTrip. Search around an area you expect to be good riding country, not around a city centre.",
      inputSchema: z.object({
        location,
        radiusKm: z.number().min(5).max(40).optional().describe("Search radius, default 25, max 40"),
        minLengthKm: z.number().min(1).optional().describe("Ignore roads shorter than this, default 5"),
        limit: z.number().int().min(1).max(25).optional().describe("Max roads returned, default 12"),
      }),
      run: trace("searchRoads", cached("searchRoads", searchRoads)),
    },
    {
      name: "calculateTrip",
      outputSchema: calculateTripOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description: `Route through waypoints in order with a motorcycle profile. Returns a routeId identifying this exact routed trip, real road distance, and per leg and in total: estimated riding time and average speed (from each road segment's speed limit and bends, without stops or traffic; the router's own pessimistic time is given as routerUpperBoundTime), main roads, and a Google Maps link. speedLimits gives openRoadPct (share of distance outside built-up areas and off motorways, the figure to maximise), km and percent in zones of 30 km/h or less and of 31-50 km/h (untagged streets in built-up areas are counted as 50 zones), above 50, and untagged open road (assumed at the legal default of its country and region), plus the longest 30 and 50 stretches by road name so you can move waypoints to bypass them. savedRoadbooks compares the route with the rider's saved roadbooks: a verdict plus the percent of this route that runs on roads of each similar saved ride. ratedRoads tells how much of it runs on roads the rider rated 0-1 (avoid) or 4-5 (loved). speedLimits.surface gives the km on cobbles or setts and on unpaved surfaces, with the stretches by road. speedLimits.fastExpressway gives the km and share on roads that are not motorways but are limited to 100 km/h or more (expressways), with the longest stretches: keep it small for a leisure ride. Motorways: the result says whether the rider currently permits them (motorwaysPermitted) and whether this trip was routed with them excluded (motorwaysAvoided). When they are not permitted they are excluded whatever you pass; if usesMotorway is still true, no motorway-free route exists between those waypoints and they must be changed. When they are permitted, pass avoidMotorways false to let the router take them where faster. A waypoint the router can only reach by a dead-end street or a side road makes a useless out-and-back (a church, a cemetery, a village centre off the road): such a waypoint is moved to the junction where the detour starts and the trip is routed again, and adjustedWaypoints lists each with the detour's length; pass exactWaypoints true only when the rider wants that exact place visited. Use it to check every candidate loop; straight-line guesses are not reliable on winding roads.`,
      inputSchema: z.object({
        waypoints,
        roundTrip: z.boolean().optional().describe("Return to the first waypoint at the end, default false"),
        avoidMotorways: z
          .boolean()
          .optional()
          .describe(
            "Default true. False takes motorways where faster, and only has effect when the rider permits motorways",
          ),
        exactWaypoints: z
          .boolean()
          .optional()
          .describe(
            "Default false. True keeps every waypoint exactly where it is, even at the end of a dead-end street: only for a place the rider wants to visit",
          ),
      }),
      run: trace("calculateTrip", async (input: CalculateTripInput) => {
        const id = nextRouteId(context, scope);
        const trip = await cachedTrip({
          waypoints: input.waypoints,
          roundTrip: input.roundTrip ?? false,
          avoidMotorways: !mayUseMotorways(input.avoidMotorways),
          exactWaypoints: input.exactWaypoints,
        });
        const route = registerRoute(context, trip, id);
        return {
          routeId: route.id,
          motorwaysPermitted: !context.preferences.avoidMotorways,
          ...trip.result,
          savedRoadbooks: savedRideOverlap(context, route.cells),
          ratedRoads: ratedOverlap(context, route.cells),
        };
      }),
    },
    {
      name: "importRoute",
      outputSchema: importRouteOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description:
        "Turn a route file the rider has (GPX track or route, KML line; a path on this machine) into a routed trip: its line is reduced to waypoints and routed with the motorcycle profile, with waypoints added where the router strays from the file. Returns a routeId like calculateTrip, with the same figures and checks, plus fidelityPct (share of the file's line the routed trip follows; under 90% say where it differs, e.g. motorways avoided), the file's name and length, and the waypoints used, which you can edit and route again with calculateTrip. Present, finish and save it like any planned ride.",
      inputSchema: z.object({ file: z.string().describe("Path of the .gpx or .kml file") }),
      run: trace("importRoute", async (input: { file: string }) => {
        const file = readRouteFile(input.file.replace(/^~(?=\/)/, process.env.HOME ?? "~"));
        const id = nextRouteId(context, scope);
        const imported = await importRoute(file, {
          avoidMotorways: context.preferences.avoidMotorways,
          route: (trip) => cachedTrip(trip),
        });
        const route = registerRoute(context, imported.trip, id);
        return {
          routeId: route.id,
          file: { name: file.name, lengthKm: file.lengthKm, loop: file.roundTrip },
          fidelityPct: imported.fidelityPct,
          legsOffTheFile: imported.weakLegs,
          waypoints: imported.waypoints,
          roundTrip: imported.roundTrip,
          motorwaysPermitted: !context.preferences.avoidMotorways,
          ...imported.trip.result,
          savedRoadbooks: savedRideOverlap(context, route.cells),
          ratedRoads: ratedOverlap(context, route.cells),
        };
      }),
    },
    {
      name: "getTraffic",
      outputSchema: getTrafficOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description:
        "Expected traffic along a route for a given departure time: travel time with traffic, free-flow time and the delay between them. Meant for the final loop once it is chosen on road data, not for comparing candidates. trafficDelayMinutes is the expected congestion for that departure (travel time minus free-flow time); incidentDelayMinutes is the part due to reported incidents. Report trafficDelayMinutes on top of the riding-time estimate from calculateTrip. May report that no traffic source is configured; in that case say so in the answer instead of estimating.",
      inputSchema: z.object({
        waypoints,
        departAt: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/)
          .describe("Local departure date-time, e.g. 2026-10-03T09:00:00"),
        roundTrip: z.boolean().optional().describe("Return to the first waypoint at the end, default false"),
        avoidMotorways: z
          .boolean()
          .optional()
          .describe("Use the same value as the calculateTrip call for this route. Default true"),
      }),
      run: trace("getTraffic", (input: Parameters<typeof getTraffic>[0]) =>
        getTraffic({ ...input, avoidMotorways: !mayUseMotorways(input.avoidMotorways) }),
      ),
    },
    {
      name: "getDaylight",
      outputSchema: getDaylightOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description:
        "Sunrise, sunset, first and last usable light, and daylight hours for a place and a date, any date. Use it to set the departure time and to check the return is before sunset; weather results carry the same figures for the forecast day.",
      inputSchema: z.object({
        location,
        date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .describe("YYYY-MM-DD"),
      }),
      run: trace("getDaylight", cached("getDaylight", getDaylight)),
    },
    {
      name: "getSpeedCameras",
      outputSchema: getSpeedCamerasOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description:
        "Fixed speed cameras mapped in OpenStreetMap on or beside a routed trip, with position along the route, leg, posted limit and direction. Call it for the final loop so the itinerary can warn where to watch the speed. Fixed cameras only, no mobile controls, and only those mappers recorded.",
      inputSchema: z.object({ routeId: z.string().describe("routeId from calculateTrip") }),
      run: trace("getSpeedCameras", async (input: { routeId: string }) => {
        const route = context.routes.get(input.routeId);
        if (!route) throw new Error(`Unknown routeId ${input.routeId}; route the loop with calculateTrip first.`);
        return cachedAlong("getSpeedCameras", route.trip.shapes, () =>
          speedCamerasAlong(route.trip.shapes, route.trip.result.legs),
        );
      }),
    },
    {
      name: "findStops",
      outputSchema: findStopsOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description:
        "Fuel stations, cafés, restaurants and bakeries within a short detour of a routed trip, ordered by distance from the start, with opening hours when mapped. Use it on the final loop to place a fuel stop within the tank range and a coffee or lunch stop at a sensible point, and name them in the itinerary.",
      inputSchema: z.object({
        routeId: z.string().describe("routeId from calculateTrip"),
        kinds: z
          .array(z.enum(["fuel", "cafe", "restaurant", "bakery"]))
          .min(1)
          .optional()
          .describe("Default fuel and cafe"),
        radiusM: z
          .number()
          .int()
          .min(50)
          .max(2000)
          .optional()
          .describe("Max detour from the route in metres, default 400"),
        limitPerKind: z.number().int().min(1).max(40).optional().describe("Default 15"),
      }),
      run: trace(
        "findStops",
        async (input: { routeId: string; kinds?: StopKind[]; radiusM?: number; limitPerKind?: number }) => {
          const route = context.routes.get(input.routeId);
          if (!route) throw new Error(`Unknown routeId ${input.routeId}; route the loop with calculateTrip first.`);
          const kinds = input.kinds ?? ["fuel", "cafe"];
          const radiusM = input.radiusM ?? 400;
          const limit = input.limitPerKind ?? 15;
          return cachedAlong(`findStops|${kinds.join("+")}|${radiusM}|${limit}`, route.trip.shapes, () =>
            stopsAlong(route.trip.shapes, route.trip.result.legs, kinds, radiusM, limit),
          );
        },
      ),
    },
    {
      name: "planStops",
      outputSchema: planStopsOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description:
        "Choose the stops of a routed trip from the rider's bike profile: the last fuel station before each fuel deadline (tank range minus reserve, from the fuel at departure), a café or bakery pause after the pause interval, a restaurant where the ride crosses midday, preferring places open at the arrival time when the ride date is given. Returns the stops with arrival times and whether each is open, the return time with breaks, warnings (no fuel in reach, long stint), and navigation links that include the stops so they are announced on the bike. Call it once for the final loop, after calculateTrip, and name the stops in the itinerary. findStops is only for browsing alternatives.",
      inputSchema: z.object({
        routeId: z.string().describe("routeId from calculateTrip"),
        departure: z
          .string()
          .regex(/^\d{1,2}:\d{2}$/)
          .describe("Planned departure time, HH:MM"),
        date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Ride date, to check opening hours at arrival"),
        fuelAtStartKm: z
          .number()
          .min(10)
          .optional()
          .describe("Range left in the tank at departure, km; default a full tank"),
      }),
      run: trace(
        "planStops",
        async (input: { routeId: string; departure: string; date?: string; fuelAtStartKm?: number }) => {
          // Opening hours and the forecast for an hour already gone help no one: say so, in code.
          const now = context.now?.() ?? new Date();
          const pad = (n: number) => String(n).padStart(2, "0");
          const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
          const clock = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
          const departure = input.departure.trim().replace(/^(\d):/, "0$1:");
          if (input.date && (input.date < today || (input.date === today && departure < clock))) {
            throw new Error(
              `Departure ${input.date} ${input.departure} is already past (now ${today} ${clock}). Plan for a later day or time, or ask the rider which day they mean.`,
            );
          }
          const route = context.routes.get(input.routeId);
          if (!route) throw new Error(`Unknown routeId ${input.routeId}; route the loop with calculateTrip first.`);
          const { trip } = route;
          const profile = store.getProfile();
          const candidates = await stopCandidatesFor(store, trip.shapes, trip.result.legs);
          const plan = await locateStops(
            planStops(trip.result.legs, candidates, profile, input.departure, input.fuelAtStartKm, input.date ?? null),
          );
          context.stopPlans.set(route.id, plan);
          const stopPoints = plan.stops.map((s) => {
            const [lat = 0, lon = 0] = s.coords.split(",").map(Number);
            return { lat, lon, label: `${s.kind}: ${s.name}`, km: s.kmAlongRoute };
          });
          const waypoints = [trip.result.legs[0]!, ...trip.result.legs].map((leg, i) => {
            const [lat = 0, lon = 0] = (i === 0 ? leg.fromCoords : leg.toCoords).split(",").map(Number);
            return { lat, lon };
          });
          const navigationLinksWithStops = pinnedMapsLinks(waypoints, trip.shapes, stopPoints);
          return {
            profile,
            ...plan,
            navigationLinksWithStops,
            ...overviewWhenSplit(waypoints, trip.shapes, navigationLinksWithStops.length),
            alternatives: {
              fuel: candidates.fuel.slice(0, 12).map((f) => `${f.name} km ${f.kmAlongRoute}`),
              cafeOrBakery: [...candidates.cafe, ...candidates.bakery]
                .sort((a, b) => a.kmAlongRoute - b.kmAlongRoute)
                .slice(0, 12)
                .map((c) => `${c.name} km ${c.kmAlongRoute}`),
              restaurant: candidates.restaurant.slice(0, 8).map((r) => `${r.name} km ${r.kmAlongRoute}`),
            },
          };
        },
      ),
    },
    {
      name: "checkConditions",
      outputSchema: checkConditionsOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description:
        "Crosswind and low-sun glare along a routed trip for a date and departure: stretches where gusts blow 35 km/h or more across the direction of travel (50 or more: strong), and stretches where the sun is low (0-15 degrees) within 30 degrees ahead at the time of passage. Wind needs the date within 16 days; glare works for any date. Call it on the final loop and name any stretch in the itinerary; a long glare stretch on the way home can be a reason to leave earlier.",
      inputSchema: z.object({
        routeId: z.string().describe("routeId from calculateTrip"),
        date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .describe("Ride date, YYYY-MM-DD"),
        departure: z
          .string()
          .regex(/^\d{1,2}:\d{2}$/)
          .describe("Departure time, HH:MM"),
      }),
      run: trace("checkConditions", async (input: { routeId: string; date: string; departure: string }) => {
        const route = context.routes.get(input.routeId);
        if (!route) throw new Error(`Unknown routeId ${input.routeId}; route the loop with calculateTrip first.`);
        const { trip } = route;
        let wind: Awaited<ReturnType<typeof windAlong>> | undefined;
        try {
          wind = await windAlong(trip.shapes, input.date, getWeather);
        } catch {
          // Beyond the forecast range: glare only.
        }
        const timezone = wind?.timezone ?? "Europe/Paris";
        return analyseConditions({
          shapes: trip.shapes,
          legMinutes: trip.result.legs.map((l) => l.ridingMinutes),
          date: input.date,
          departure: input.departure,
          utcOffsetSeconds: utcOffsetSecondsOn(timezone, input.date),
          wind: wind?.points,
        });
      }),
    },
    {
      name: "scoutAreas",
      outputSchema: scoutAreasOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description:
        "Send one scout per area, in parallel, to find the best loop from the start point through that area within the constraints. Each scout searches roads, assembles and routes a loop, reads its open-road and slow-zone shares, checks the weather, and reports a candidate with its routeId, which you can present directly or route again (free, cached) to refine. Use it once at the start of a new leisure ride with 2 to 4 areas; not for edits, questions or practical trips. Give each area a name and a central town or village of good riding country, not a city.",
      inputSchema: z.object({
        areas: z
          .array(z.object({ name: z.string().describe("Short name for the area, e.g. Vercors"), location }))
          .min(1)
          .max(4),
        rideDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .describe("Ride day, YYYY-MM-DD"),
        departure: z.string().describe("Planned departure time, HH:MM"),
        maxDistanceKm: z.number().nullable().describe("Hard distance cap from the rider's request, or null"),
        maxRidingMinutes: z.number().nullable().describe("Hard riding-time cap in minutes, or null"),
        constraints: z
          .string()
          .describe("The rider's request and constraints, in one paragraph, as scouts will not see the conversation"),
        start: z
          .string()
          .nullish()
          .describe(
            'Start and end point of the loops when the request names one other than the rider\'s home ("from Thuin"): town or "lat,lon". Omit for the home',
          ),
      }),
      run: trace("scoutAreas", (input: Parameters<typeof scoutAreas>[1]) => scoutAreas(context, input)),
    },
  ];
  return tools.filter((tool) => {
    if (tool.name === "scoutAreas" && !options.scouts) return false;
    return !options.only || options.only.includes(tool.name);
  });
}
