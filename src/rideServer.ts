// MCP server: exposes the ride tools to any Model Context Protocol client
// (Claude Code, Claude desktop, other agents). The client's own model does the
// planning; this process provides tools, state and the planning prompt.
// Standard output carries the protocol, so all logging goes to stderr.
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { describeSituation, SYSTEM_CORE } from "./agent.ts";
import { checkItinerary, parseLimits } from "./checks.ts";
import { rideBriefing } from "./briefing.ts";
import { routeCells } from "./geometry.ts";
import {
  addRideNote,
  applyReview,
  clockAt,
  formatReview,
  pendingNotesSummary,
  readTrack,
  readTrackOrigin,
  reviewRide,
  rideToReview,
} from "./feedback.ts";
import { deleteForm, duplicateForm, scopeForm, type ElicitForm, reviewDecisions, reviewForm } from "./elicit.ts";
import { deleteRideQuestion, deleteRoadbookQuestion, rideOnDay, rideToBrief, roadbookOf } from "./housekeeping.ts";
import { describeRoadbookFile, exportSavedRide, exportSavedRideGpx, pushableRoadbookFile, writeGpx } from "./gpx.ts";
import { pushFile } from "./remote.ts";
import { currentContext } from "./requestContext.ts";
import { rideMapPng } from "./rideMap.ts";
import { RIDE_OUTPUT_SCHEMAS } from "./rideOutputSchemas.ts";
import { localDay, parseDeparture, parseRideDay, planRideFrom } from "./planRide.ts";
import {
  DuplicateRideError,
  enrichRide,
  copyRoadbook,
  followingRides,
  formatRideDetail,
  rateRoadbook,
  rateStretch,
  scopeQuestion,
  restoreVersion,
  formatRatedRoads,
  formatRideDayPage,
  formatRoadbookPage,
  replanStops,
  saveCurrentRide,
  tripFigures,
} from "./library.ts";
import { startPoint } from "./start.ts";
import { formatRideMarkdown, writeRideMarkdown } from "./markdown.ts";
import { SCOUT_MODEL } from "./model.ts";
import { formatForClients } from "./capabilities.ts";
import { SCOUT_SYSTEM, type ScoutInput, scoutBrief, scoutStart, scoutsUnavailable } from "./scouts.ts";
import { effectivePreferences } from "./preferences.ts";
import { describeProfile } from "./profile.ts";
import type { RideContext } from "./session.ts";
import { formatStopPlan } from "./stops.ts";
import {
  applyProposalDecisions,
  formatRecordedReview,
  recordedReviewFacts,
  reviewRecordedRide,
} from "./recordedReview.ts";
import { recordedGpxChunk, recordedRideDetails } from "./recordedTelemetry.ts";
import { Store } from "./store.ts";
import { resolvePoint, setGeoAnchor, usePersistentGeoCache } from "./tools/geo.ts";
import { createToolDefinitions } from "./tools/index.ts";
import { computeTrip } from "./tools/trip.ts";
import { emptyUsage, estimateCostUsd } from "./usage.ts";

/** What one rider's MCP server is made of: the server, and the pieces a host needs to start it. */
export interface RideServer {
  server: McpServer;
  context: RideContext;
  runId: number;
  /** Set the start point (from `RIDE_HOME`, say) before the first tool call. */
  setHome(location: string): Promise<string>;
  /** Set the start point the rider saved in their library, if there is one; false when there is none or it cannot be found. */
  restoreHome(): Promise<boolean>;
}

/**
 * The MCP server of one rider, over their library (ADR 0027). Everything that was the state of the process, the routes
 * of a session, the preferences, the start point, is a variable of this call, so a host can hold one server per rider
 * and per session; `mcp.ts` holds one for the terminal's stdio client. Place-name state is kept in the request context
 * (`requestContext.ts`), which the caller sets around the calls that reach it.
 */
export function createRideServer(
  store: Store,
  options: { home?: string } = { home: process.env.RIDE_HOME },
): RideServer {
  // Lookups past their time are never read again; the terminal app drops them at start too.
  store.cachePurgeExpired();
  // Place names for coordinates never change: keep them across sessions.
  usePersistentGeoCache({
    get: (key) => store.cacheGet<string>(key),
    set: (key, value) => store.cacheSet(key, "reverseGeocode", value, 365 * 24 * 3_600_000),
  });
  const usage = emptyUsage("mcp-client", "n/a");
  const runId = store.startRun({
    home: options.home ?? "",
    request: "mcp session",
    usage,
    costUsd: null,
    result: null,
    rideId: null,
    error: null,
  });

  const context: RideContext = {
    store,
    // The rider's saved preferences over the host's environment over the defaults.
    preferences: effectivePreferences(store.getSettings()),
    // Placeholder until a start point is set; tools refuse to run before that.
    home: { lat: 0, lon: 0, label: "" },
    allowRepeat: false,
    lineage: new Set(),
    routes: new Map(),
    runId,
    usage,
    trace: (event) => store.addTrace(runId, event),
    stopPlans: new Map(),
  };
  let homeInput = options.home ?? "";
  let lastSavedId: number | null = null;
  // The roadbook being worked on: opened for a change, or saved in this session.
  // Saving changes it in place (a version is kept); a new ride starts without one.
  let inHand: number | null = null;
  const requests: string[] = [];
  let lastRouteId: string | null = null;

  /**
   * Keep the run row current. The client's model is invisible here, so the
   * token figures are the scouts' alone, priced at the scout model; the ride
   * figures come from the saved ride, else from the last routed trip.
   */
  function syncRun(): void {
    const route = lastRouteId ? context.routes.get(lastRouteId) : undefined;
    const trip = route?.trip.result;
    const limits = trip?.speedLimits as
      | {
          openRoadPct?: number;
          limit31to50?: { pct: number };
          limit30OrLess?: { pct: number };
          motorwayKm?: number;
          timeOnRoads70PlusPct?: number;
        }
      | undefined;
    store.updateRun(runId, {
      home: homeInput,
      request: requests.length ? requests.join(" / ") : "mcp session (no plan-ride prompt used)",
      usage,
      costUsd: usage.modelCalls ? estimateCostUsd({ ...usage, model: SCOUT_MODEL }) : null,
      result: trip
        ? {
            distanceKm: trip.totalDistanceKm,
            ridingMinutes: trip.totalRidingMinutes,
            openRoadPct: limits?.openRoadPct ?? null,
            pct50: limits?.limit31to50?.pct ?? null,
            pct30: limits?.limit30OrLess?.pct ?? null,
            motorwayKm: limits?.motorwayKm ?? null,
          }
        : null,
      rideId: lastSavedId,
      error: null,
    });
  }

  async function setHome(location: string): Promise<string> {
    const point = await setGeoAnchor(location);
    context.home = point;
    homeInput = location;
    syncRun();
    return point.label;
  }

  /** The start point the rider saved, set for this session; a place that cannot be found now is left for the rider to give again. */
  async function restoreHome(): Promise<boolean> {
    const saved = store.getSettings().home;
    if (!saved) return false;
    try {
      await setHome(saved);
      return true;
    } catch {
      return false;
    }
  }

  const settingsText = () => {
    const pending = pendingNotesSummary(store);
    return `${describeSituation(homeInput, context.home.label ? context.home : undefined, context.preferences, new Date(), true)}\nBike: ${describeProfile(store.getProfile())}.\nSaved rides: ${store.listRides().length}. Trace run id: ${runId}.${pending ? `\n${pending}: offer to review them (reviewRide).` : ""}`;
  };

  // API scouts need a key of their own. Without them, a client that runs
  // subagents in parallel (Claude Code) scouts with those, on the rider's plan,
  // through this same server so their routeIds are valid here (ADR 0021).
  const scoutsOff = scoutsUnavailable();
  const CLIENT_SCOUTS = `API scouts are off here (${scoutsOff}), so scoutAreas cannot run. Scout with your own subagents instead when you can run them in parallel (in Claude Code, the Agent tool): pick the 2-4 areas, start one subagent per area in the same turn, and give each the scout brief below with its area, the start point (name and coordinates), the date, the departure and the rider's limits and targets written in. Subagents reach this same server, so the routeIds they report are valid here: compare their reports, take the best candidate and finish it as usual. Without subagents, explore the areas yourself with recallArea, searchRoads, calculateTrip and getWeather.

Scout brief:
${SCOUT_SYSTEM}
Use only the agentMotoride tools (recallArea, searchRoads, calculateTrip, getWeather, reportScout), never shell commands, scripts or web search. Before answering, call reportScout once with your area, its central town, whether you found a loop, the routeId of your best loop if you routed one, and your verdict in one sentence: later sessions remember it. Then end with a short report: area, found (yes or no), routeId, distance, riding time, open-road, long-straight and 50-zone shares, weather, verdict in one sentence.`;

  /** scoutAreas without API scouts: the way to scout with subagents, and each area's brief ready to hand over. */
  async function clientScouting(input: ScoutInput): Promise<string> {
    const start = await scoutStart(context, input);
    return JSON.stringify({
      reports: [],
      notes: [CLIENT_SCOUTS],
      briefs: input.areas.map((area) => ({ area: area.name, brief: scoutBrief(context, input, area, start) })),
    });
  }

  // Server instructions reach the client's system prompt at connection time, so
  // the method applies even when the rider types in plain words instead of using
  // the plan-ride command. Kept to the essentials; the command carries the rest.
  const INSTRUCTIONS = `agentMotoride plans one-day motorcycle rides and keeps the rider's library of saved rides. Anything the rider says about rides, trips, loops, routes, the library, stops, cameras, weather for a ride, or a ride-day briefing is a request for this server's tools: showRoadbook, showRoadbookMap, listRoadbooks, listRides, rideBriefing, refreshRoadbook, rateRide, exportGpx, exportMarkdown, planningGuide and the planning tools. Never run shell commands, scripts or web searches for these, and never look for a "ride" program: "ride show 7" or "/ride plan ..." typed by the rider means "use the ride tools" (here: showRoadbook for ride 7). A roadbook is a saved loop or trip, with a number ("roadbook 7"; riders may also say "ride 7" for it); a ride is a roadbook on one day, named by its date ("Saturday's ride"): listRoadbooks lists the first, listRides the second, 20 per page. "Plan a ride from roadbook 7 on Saturday at 9", or "plan a ride on Saturday" once a roadbook is the one being discussed, is planRide: it adds a ride to that roadbook, never a copy; replan or edit the route only when the rider asks for a change. "Saturday was cold, 3 out of 5" rates the day: rateRide with day, which never marks a road; "never again" about a road rates the roadbook, a leg or a note. "That stretch from Ere to Hollain was great, 5" about part of a ride is rateStretch (no roadbook). "Not riding Saturday" is cancelRide; deleteRoadbook and deleteRide only when the rider asks to delete, and they ask the rider first. When the rider asks what the app can do or how to do something, call capabilities and show it. Plain words are enough, slash commands are only shortcuts: before planning any new ride asked in plain words, in any client, call planningGuide with the rider's request and follow it, with roadbook set when it changes a saved roadbook (the plan-ride and edit-roadbook commands already carry that guidance).
For the rider's actual recorded rides (including free rides), use listRecordedRides and getRecordedRide for telemetry, exportRecordedRideGpx for the original uploaded track, and reviewRecordedRide only to compare guessed limits against a roadbook. Compare original phone lean with the separate GPS-path equilibrium-lean reanalysis; neither directly measures roll and the GPX cannot establish that the tyres slipped.
For a new leisure ride: call listSavedRoadbooks and recallArea around the start (what earlier sessions learnt: scouted areas and their verdicts, known winding roads), then ${scoutsOff ? "scout 2-4 areas with parallel subagents as planningGuide explains (API scouts are off here, scoutAreas cannot run)" : "scoutAreas with 2-4 areas"}, skipping areas recently found poor${scoutsOff ? "" : " (or searchRoads and calculateTrip yourself if scouts are unavailable)"}, pick the best candidate, then finish it: getDaylight, getWeather along the loop for the riding hours, getSpeedCameras, checkConditions (crosswind, low sun) with the date and departure, planStops with the date and departure, getTraffic for the departure. Before presenting it, call checkItinerary with its routeId, the rider's request and your text, and fix what it reports once (or say plainly which limit cannot be met). Present the itinerary in plain text (never JSON) with legs named by towns, the figures from the tools, the stops with times, the navigation links from planStops (and its overviewLink as "Whole ride (overview, not for navigation)" when there are several parts), and end with one line "Route: <routeId>". Save only when the rider asks, with saveRoadbook; after a change to a saved roadbook, saving changes it in place and keeps the previous version (restoreRoadbook undoes it), and asCopy is only for a rider who wants a separate copy. During a ride, a remark about the road ("last 10 min awesome", "cobbles, never again") is a note: call addRideNote at once with the rider's words, and a rating 0-5 only when they gave one. After the ride, reviewRide places the notes on the recorded track (gpxPath) or on the plan, shows detours and pace, and proposes ratings; apply them with reviewRide and decisions only once the rider confirms. If the rider has a route file (GPX or KML, from another app, a club or a friend), call importRoute with its path: it returns a routeId to present, finish and save like a planned ride. If the rider shares an image (photo of a paper map, route screenshot, list of places), read the places on it in order and route them with calculateTrip by name, then finish the ride as usual. For an edit or a question about a saved ride, work from its data (showRoadbook) without replanning. For a practical trip (commute), route point to point, motorways if permitted, with traffic.`;

  const server = new McpServer({ name: "agentMotoride", version: "0.1.0" }, { instructions: INSTRUCTIONS });
  /**
   * A result for a tool that declares an outputSchema: the object as
   * structuredContent (what a typed client or code-mode binding reads), and a
   * text block for clients that only read text, the object as JSON unless a
   * sentence reads better for the model.
   */
  const structuredResult = (structured: Record<string, unknown>, readable?: string) => ({
    content: [{ type: "text" as const, text: readable ?? JSON.stringify(structured) }],
    structuredContent: structured,
  });

  /** Whether the client can show a form to the rider (MCP elicitation). */
  const canElicit = () => Boolean(server.server.getClientCapabilities()?.elicitation);

  /** Ask the rider through the client; a person needs longer than a request's default timeout. */
  async function ask(form: ElicitForm): Promise<Record<string, unknown> | null> {
    const result = await server.server.elicitInput(
      { message: form.message, requestedSchema: form.requestedSchema } as Parameters<
        typeof server.server.elicitInput
      >[0],
      { timeout: 10 * 60_000 },
    );
    context.trace({ scope: "main", kind: "user", name: "elicitation", payload: { action: result.action } });
    return result.action === "accept" ? (result.content ?? {}) : null;
  }

  /**
   * The four MCP hints of every tool this file registers, set on purpose: clients
   * use them to decide what may run without asking. Shared tools carry theirs in
   * src/tools/index.ts. A tool missing here stops the server at start.
   */
  const HINTS: Record<string, ToolAnnotations> = {
    // changes session settings and the bike profile; geocodes the start point
    rideSettings: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    checkItinerary: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    // adds a ride to the library, then gathers its extras online
    saveRoadbook: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    // writes a file, overwriting one at the given path; may route a saved ride again
    exportGpx: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    // recomputes a ride's derived figures; ratings and notes are kept
    refreshRoadbook: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    rideBriefing: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    showRoadbookMap: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    showRoadbook: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    // writes a file, overwriting one at the given path
    exportMarkdown: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    // each call stores one more note
    // Sets a ride's or a leg's rating, replacing the previous one; same call, same state.
    rateRide: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    addRideNote: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    // stores placements and road ratings; map matching online
    reviewRide: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    listRecordedRides: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    getRecordedRide: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    exportRecordedRideGpx: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    // stores the limits the rider confirmed or turned down; the same answers again change nothing more
    reviewRecordedRide: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    listRides: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    listRoadbooks: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    // Adds or updates a ride; the same call again changes nothing more. Reads forecasts and map data.
    planRide: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    cancelRide: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    // Deletes, once the rider confirmed; the same call again finds nothing more to delete.
    deleteRoadbook: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    deleteRide: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    // The replaced design is kept as a version: nothing is lost, but each call adds one.
    restoreRoadbook: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    copyRoadbook: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    keepRoadbookVersion: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    // Adds a remembered verdict; may resolve the area's town through a public geocoder.
    reportScout: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    // Routes the stretch on the public router, then stores a rating: each call adds one.
    rateStretch: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    listRatedRoads: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    capabilities: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    deleteStretchRating: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    planningGuide: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  };
  const hintsOf = (name: string): ToolAnnotations => {
    const hints = HINTS[name];
    if (!hints) throw new Error(`Tool ${name} declares no MCP hints: add it to HINTS in src/mcp.ts.`);
    return hints;
  };

  // The ride tools, shared with the API planner. Each call is traced and counted.
  for (const tool of createToolDefinitions(context, { scouts: true })) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.inputSchema,
        outputSchema: tool.outputSchema,
        annotations: tool.annotations,
      },
      async (args: unknown) => {
        if (!context.home.label) throw new Error("No start point yet: call rideSettings with the rider's home first.");
        usage.toolCalls++;
        const result =
          tool.name === "scoutAreas" && scoutsOff ? await clientScouting(args as ScoutInput) : await tool.run(args);
        const structured = JSON.parse(result) as Record<string, unknown>;
        if (tool.name === "calculateTrip") lastRouteId = structured.routeId as string;
        syncRun();
        return structuredResult(structured, result);
      },
    );
  }

  server.registerTool(
    "rideSettings",
    {
      description:
        "Show or change the rider's settings: start and end point, whether motorways are permitted, the long-straight and slow-zone targets, the bike profile. What the rider sets is saved in their library and applies to their next sessions too (reset forgets it). Call it first with the home when the rider has not set one. Returns the settings in force.",
      annotations: hintsOf("rideSettings"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.rideSettings,
      inputSchema: z.object({
        home: z.string().optional().describe('Start and end point: town, address or "lat,lon"'),
        allowMotorways: z.boolean().optional(),
        max30Pct: z.number().min(0).max(100).optional(),
        max50Pct: z.number().min(0).max(100).optional(),
        maxFastPct: z
          .number()
          .min(0)
          .max(100)
          .optional()
          .describe(
            "Max % of a leisure ride on fast expressways (100 km/h or more, not motorways); 100 turns the check off",
          ),
        maxStraightPct: z
          .number()
          .min(0)
          .max(100)
          .optional()
          .describe(
            "Target max % of distance on long straights (2 km or more on one straight line); weighs more than 50 zones",
          ),
        allowRepeat: z.boolean().optional().describe("Accept rides that repeat saved ones"),
        tankRangeKm: z.number().positive().optional().describe("Bike profile: realistic range on a full tank"),
        reserveKm: z
          .number()
          .positive()
          .optional()
          .describe("Bike profile: fuel this many km before the range runs out"),
        pauseEveryMin: z.number().positive().optional().describe("Bike profile: pause after this much riding"),
        maxStintMin: z.number().positive().optional(),
        lunch: z.boolean().optional().describe("Bike profile: plan a lunch stop when the ride spans midday"),
        reset: z
          .boolean()
          .optional()
          .describe(
            "Forget the settings saved for this rider (start point, road preferences): the host's defaults apply again",
          ),
      }),
    },
    async (args) => {
      const { tankRangeKm, reserveKm, pauseEveryMin, maxStintMin, lunch } = args;
      if ([tankRangeKm, reserveKm, pauseEveryMin, maxStintMin, lunch].some((v) => v !== undefined)) {
        store.setProfile({ tankRangeKm, reserveKm, pauseEveryMin, maxStintMin, lunch });
      }
      if (args.reset) {
        // Back to the host's defaults: what the rider saved is forgotten (the start point stays for this session).
        store.clearSettings();
        Object.assign(context.preferences, effectivePreferences({}));
      }
      if (args.home) {
        await setHome(args.home);
        store.setSettings({ home: args.home });
      }
      if (args.allowMotorways !== undefined) context.preferences.avoidMotorways = !args.allowMotorways;
      if (args.max30Pct !== undefined) context.preferences.max30Pct = args.max30Pct;
      if (args.max50Pct !== undefined) context.preferences.max50Pct = args.max50Pct;
      if (args.maxFastPct !== undefined) context.preferences.maxFastPct = args.maxFastPct;
      if (args.maxStraightPct !== undefined) context.preferences.maxStraightPct = args.maxStraightPct;
      // What the rider chose is kept for their next sessions.
      store.setSettings({
        avoidMotorways: args.allowMotorways === undefined ? undefined : !args.allowMotorways,
        max30Pct: args.max30Pct,
        max50Pct: args.max50Pct,
        maxFastPct: args.maxFastPct,
        maxStraightPct: args.maxStraightPct,
      });
      if (args.allowRepeat !== undefined) context.allowRepeat = args.allowRepeat;
      const profile = store.getProfile();
      const { avoidMotorways, max30Pct, max50Pct, maxFastPct, maxStraightPct } = context.preferences;
      return structuredResult(
        {
          home: context.home.label ? context.home : null,
          preferences: { avoidMotorways, max30Pct, max50Pct, maxFastPct, maxStraightPct },
          allowRepeat: context.allowRepeat,
          bike: {
            tankRangeKm: profile.tankRangeKm,
            reserveKm: profile.reserveKm,
            pauseEveryMin: profile.pauseEveryMin,
            maxStintMin: profile.maxStintMin,
            lunch: profile.lunch,
          },
          savedRoadbooks: store.listRides().length,
          runId,
          pendingNotes: pendingNotesSummary(store),
          situation: settingsText(),
        },
        settingsText(),
      );
    },
  );

  // Client subagents scout without the API scouts' session, so their verdict is
  // handed in here and traced like an API scout's report: the road memory learns it.
  server.registerTool(
    "reportScout",
    {
      description:
        "For a scout subagent, once, before it answers: its verdict on its area, remembered for later sessions (recallArea lists it with its age). Give the routeId of the best loop it routed, if any: distance, open-road and 50-zone shares and the place of the verdict are taken from that loop, not from your text. Without a loop, the area's central town places it.",
      annotations: hintsOf("reportScout"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.reportScout,
      inputSchema: z.object({
        area: z.string().describe("Name of the area scouted, e.g. Condroz"),
        location: z.string().describe("Central town of the area, e.g. Ciney"),
        found: z.boolean().describe("Whether a loop meeting the rider's hard limits was found"),
        routeId: z.string().optional().describe("routeId of the best loop routed with calculateTrip, if any"),
        verdict: z.string().describe("One sentence: what the area offers, or why not"),
      }),
    },
    async (args) => {
      if (!context.home.label) throw new Error("No start point yet: call rideSettings with the rider's home first.");
      const route = args.routeId ? context.routes.get(args.routeId) : undefined;
      if (args.routeId && !route) {
        throw new Error(`Unknown routeId ${args.routeId}; it must come from calculateTrip in this session.`);
      }
      let waypoints: string[];
      let figures: { distanceKm?: number; openRoadPct?: number | null; pct50?: number | null } = {};
      if (route) {
        const { legs, totalDistanceKm, speedLimits } = route.trip.result;
        const shares = speedLimits as { openRoadPct?: number; limit31to50?: { pct: number } } | undefined;
        waypoints = [...legs.map((leg) => leg.fromCoords), legs.at(-1)!.toCoords];
        figures = {
          distanceKm: totalDistanceKm,
          openRoadPct: shares?.openRoadPct ?? null,
          pct50: shares?.limit31to50?.pct ?? null,
        };
      } else {
        const place = await resolvePoint(args.location);
        waypoints = [`${place.lat},${place.lon}`];
      }
      const verdict = args.verdict.trim().slice(0, 300);
      context.trace({
        scope: `scout:${args.area}`,
        kind: "answer",
        name: "report",
        payload: { area: args.area, found: args.found, routeId: args.routeId ?? null, waypoints, ...figures, verdict },
      });
      usage.toolCalls++;
      syncRun();
      const shown = route
        ? `, ${figures.distanceKm} km, ${figures.openRoadPct ?? "?"}% open road, ${figures.pct50 ?? "?"}% in 50 zones`
        : "";
      return structuredResult(
        {
          remembered: true,
          area: args.area,
          found: args.found,
          routeId: args.routeId ?? null,
          distanceKm: figures.distanceKm ?? null,
          openRoadPct: figures.openRoadPct ?? null,
          pct50: figures.pct50 ?? null,
          verdict,
        },
        `Remembered: ${args.area}, ${args.found ? "a loop found" : "nothing good found"}${shown}. ${verdict}`,
      );
    },
  );

  server.registerTool(
    "checkItinerary",
    {
      description:
        "Check an itinerary in code before presenting it: routed distance and riding time against the caps in the rider's words, motorways when forbidden, repeats of saved rides, roads rated 0-1, and the distance stated in your text against the routed one. Returns PASS, or what failed. Fix the itinerary once and check again, or say plainly in the answer which limit cannot be met.",
      annotations: hintsOf("checkItinerary"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.checkItinerary,
      inputSchema: z.object({
        routeId: z.string().describe("routeId of the itinerary, from calculateTrip"),
        request: z.string().describe("The rider's request, in their words"),
        itinerary: z.string().describe("The itinerary text you are about to present"),
      }),
    },
    async (args) => {
      const route = context.routes.get(args.routeId);
      if (!route) throw new Error(`Unknown routeId ${args.routeId}; it must come from calculateTrip in this session.`);
      const { violations, acknowledged, notes } = checkItinerary(
        context,
        route,
        args.itinerary,
        parseLimits(args.request),
      );
      context.trace({
        scope: "main",
        kind: "check",
        name: violations.length ? "failed" : "passed",
        payload: violations,
      });
      const say = notes.length ? `\nSay it in the answer:\n${notes.map((n) => `- ${n}`).join("\n")}` : "";
      const result = { passed: !violations.length, acknowledged, violations, notes };
      if (!violations.length) return structuredResult(result, `PASS${say}`);
      return structuredResult(
        result,
        `${acknowledged ? "Failed, but your text already says a limit is missed; present it if that is the closest option." : "FAILED:"}\n${violations.map((v) => `- ${v}`).join("\n")}${say}`,
      );
    },
  );

  server.registerTool(
    "saveRoadbook",
    {
      description:
        "Save an itinerary to the rider's library. Only when the rider asks to save. routeId must be one returned by calculateTrip in this session; the saved distances and geometry come from that routed trip. A ride that duplicates a saved one (70% or more of the same roads) is refused; pass force only when the rider explicitly wants a copy. Returns the saved ride id.",
      annotations: hintsOf("saveRoadbook"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.saveRoadbook,
      inputSchema: z.object({
        routeId: z.string(),
        name: z.string().describe("A few words a rider would recognise the ride by"),
        rideDate: z.string().nullable().describe("YYYY-MM-DD or null"),
        departure: z.string().nullable().describe("HH:MM or null"),
        itinerary: z.string().describe("The itinerary text as presented to the rider"),
        request: z.string().describe("What the rider asked for, in one line"),
        force: z
          .boolean()
          .optional()
          .describe("Save even if it duplicates a saved ride; only on the rider's explicit wish"),
        asCopy: z
          .boolean()
          .optional()
          .describe(
            "Save as a separate roadbook instead of changing the one being worked on; only when the rider wants a copy or variant",
          ),
      }),
    },
    async (args) => {
      const route = context.routes.get(args.routeId);
      if (!route) throw new Error(`Unknown routeId ${args.routeId}; it must come from calculateTrip in this session.`);
      const save = (force: boolean | undefined) =>
        saveCurrentRide(
          context,
          { route, rideDate: args.rideDate, departure: args.departure, title: args.name, itinerary: args.itinerary },
          {
            name: args.name,
            request: args.request,
            parentId: inHand,
            home: homeInput,
            usage,
            force,
            asCopy: args.asCopy,
          },
        );
      const notSaved = (reason: string) =>
        structuredResult({ status: "not_saved", roadbookId: null, name: null, version: null, reason }, reason);
      let id: number;
      try {
        id = save(args.force);
      } catch (error) {
        if (!(error instanceof DuplicateRideError)) throw error;
        // The rider decides, in the client's own dialog when it has one.
        if (!canElicit()) {
          return notSaved(
            `Not saved: ${error.message} Tell the rider, and only call saveRoadbook again with force if they want the copy.`,
          );
        }
        const answer = await ask(duplicateForm(error.message));
        if (answer?.save !== true) return notSaved(`Not saved: ${error.message} The rider chose not to keep a copy.`);
        id = save(true);
      }
      const revised = id === inHand;
      lastSavedId = id;
      inHand = id;
      lastRouteId = args.routeId;
      syncRun();
      void enrichRide(store, store.findRide(String(id))!).catch(() => undefined);
      if (revised) {
        return structuredResult(
          { status: "changed", roadbookId: id, name: args.name, version: store.versionOf(id), reason: null },
          `Roadbook #${id} changed in place, now version ${store.versionOf(id)}; the previous version is kept (restoreRoadbook brings it back).${(() => {
            const following = followingRides(store, id);
            return following
              ? ` ${following.replace(/ To keep one as it was: .*$/, " To keep one as it was: keepRoadbookVersion.")}`
              : "";
          })()}`,
        );
      }
      return structuredResult(
        { status: "saved", roadbookId: id, name: args.name, version: null, reason: null },
        `Saved as roadbook #${id} "${args.name}". Export with exportGpx, or: npm run rides -- show ${id}`,
      );
    },
  );

  server.registerTool(
    "exportGpx",
    {
      description:
        "Write a ride as a GPX file for a GPS app: either a routeId from this session or the id of a saved ride. A saved ride also gets a roadbook file (speed limits and cameras) for the MobileMotoRide app. Returns the file paths.",
      annotations: hintsOf("exportGpx"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.exportGpx,
      inputSchema: z.object({
        routeId: z.string().optional(),
        roadbookId: z.number().int().optional(),
        name: z.string().optional().describe("Name inside the file, for a routeId"),
        file: z.string().optional().describe("Destination path; default exports/ in the project"),
        push: z
          .boolean()
          .optional()
          .describe(
            "Send the roadbook to the rider's own server (RIDE_REMOTE_URL, RIDE_REMOTE_TOKEN), where it is added to their library and the MotoRide app lists it. Only when the rider asks; a saved ride only. Quick: writes the GPX and sends the line, waypoints and cameras; the server traces the speed limits itself, so no roadbook file is written here.",
          ),
      }),
    },
    async (args) => {
      if (args.roadbookId !== undefined) {
        const ride = store.findRide(String(args.roadbookId));
        if (!ride) throw new Error(`No roadbook #${args.roadbookId}`);
        if (args.push && currentContext().fileRoot)
          throw new Error("This library already lives on a server: the MotoRide app lists it there, nothing to push.");
        if (args.push) {
          // Only the GPX and the push: the server traces the limits itself, so nothing is traced here.
          const gpx = await exportSavedRideGpx(store, ride, args.file);
          const pushed = await pushFile(await pushableRoadbookFile(store, ride));
          return structuredResult(
            { gpxPath: gpx.path, pushed: true, detail: pushed },
            `GPX written: ${gpx.path}\n${pushed}`,
          );
        }
        const exported = await exportSavedRide(store, ride, args.file);
        const detail = describeRoadbookFile(exported);
        return structuredResult(
          { gpxPath: exported.path, pushed: false, detail },
          `GPX written: ${exported.path}\n${detail}`,
        );
      }
      if (args.push) throw new Error("Only a saved ride can be pushed: give its roadbookId.");
      const route = args.routeId ? context.routes.get(args.routeId) : undefined;
      if (!route) throw new Error("Give a routeId from calculateTrip in this session, or a saved roadbookId.");
      const { trip } = route;
      const path = writeGpx(
        {
          name: args.name ?? `Ride ${route.id}`,
          description: `${trip.result.totalDistanceKm} km, about ${trip.result.totalRidingTime} riding. Planned with agentMotoride.`,
          legs: trip.result.legs,
          shapes: trip.shapes,
        },
        route.id,
        args.file,
      );
      return structuredResult({ gpxPath: path, pushed: false, detail: null }, `GPX written: ${path}`);
    },
  );

  server.registerTool(
    "refreshRoadbook",
    {
      description:
        "Recompute a saved ride without changing it: route the same waypoints again with the ride's own motorway setting, update distance, times, road mix and leg names, then re-gather daylight, weather, fixed cameras and stops, and rebuild the stop plan from the current bike profile. Deterministic, no planning involved; takes a minute or two. Use it when the rider says refresh, update or recompute a ride; with stopsOnly when only the stops or the bike profile changed. Returns the refreshed view, or the new stop plan. It does not renew the roadbook file the phone downloads nor its speed limits: the phone's own refresh does that.",
      annotations: hintsOf("refreshRoadbook"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.refreshRoadbook,
      inputSchema: z.object({
        roadbook: z.string().describe("Roadbook number or name"),
        stopsOnly: z
          .boolean()
          .optional()
          .describe("Only rebuild the stop plan from the current bike profile; instant when the stops are cached"),
      }),
    },
    async (args) => {
      const target = store.findRide(args.roadbook);
      if (!target) throw new Error(`No saved ride matches "${args.roadbook}". Call listRoadbooks.`);
      if (args.stopsOnly) {
        const extras = await replanStops(store, target);
        if (!extras?.stopPlan)
          throw new Error(`Roadbook #${target.id} has no stored route line; run a full refresh first.`);
        const view = formatStopPlan(extras.stopPlan, target.departure ?? "09:00", target.ridingMinutes).join("\n");
        return structuredResult({ roadbookId: target.id, stopsOnly: true, failedLookups: [], view }, view);
      }
      await setGeoAnchor(startPoint(target));
      const trip = await computeTrip({
        waypoints: target.waypoints,
        roundTrip: target.roundTrip,
        avoidMotorways: target.preferences.avoidMotorways,
      });
      if (trip.result.legs.length !== target.legs.length)
        throw new Error(
          `Roadbook #${target.id} now routes into ${trip.result.legs.length} legs instead of ${target.legs.length}; not updated.`,
        );
      store.refreshRide(target.id, tripFigures(trip, routeCells(trip.shapes)));
      const extras = await enrichRide(store, store.findRide(String(target.id))!);
      const failed = Object.entries(extras?.errors ?? {}).map(([name, reason]) => `${name}: ${reason.split(".")[0]}`);
      const view = formatRideDetail(store.findRide(String(target.id))!, store);
      return structuredResult(
        { roadbookId: target.id, stopsOnly: false, failedLookups: failed, view },
        `${failed.length ? `Some lookups failed and kept their previous result: ${failed.join("; ")}\n\n` : ""}${view}`,
      );
    },
  );

  server.registerTool(
    "rideBriefing",
    {
      description:
        "Ride-day briefing for a saved ride: forecast along the route now, daylight and return time, traffic at departure, the stops re-planned and checked against opening hours at arrival, fixed cameras, and a go, caution or no-go verdict with reasons. Deterministic; show it as returned. Without a ride, takes the next dated ride.",
      annotations: hintsOf("rideBriefing"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.rideBriefing,
      inputSchema: z.object({
        roadbook: z.string().optional().describe("Roadbook number or name; default the next planned ride"),
        date: z
          .string()
          .optional()
          .describe(
            "Day of the ride to brief, with roadbook: YYYY-MM-DD, today, saturday; default its next planned ride",
          ),
      }),
    },
    async (args) => {
      const today = localDay(new Date());
      const ride = rideToBrief(store, today, args.roadbook, args.date);
      const briefing = await rideBriefing(store, ride, today);
      return structuredResult({ roadbookId: ride.id, name: ride.name, rideDate: ride.rideDate, briefing }, briefing);
    },
  );

  server.registerTool(
    "planRide",
    {
      description:
        'Plan a ride from a saved roadbook on a date, without copying it: "plan a ride from roadbook 7 on Saturday at 9", or "plan a ride on Saturday" right after roadbook 7 was shown or discussed. Adds a ride to the roadbook (or updates the one already on that date), gathers the day: forecast along the loop, daylight, crosswind and low sun, the stop plan with opening hours at arrival, traffic at departure; returns the briefing with a go, caution or no-go verdict and the navigation links. Deterministic; show it as returned. Not for changing the route: a change ("50 km longer", "skip Tournai") goes through planningGuide with the roadbook.',
      annotations: hintsOf("planRide"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.planRide,
      inputSchema: z.object({
        roadbook: z.string().describe("Roadbook number or name"),
        date: z.string().describe("Day of the ride: YYYY-MM-DD, or in words: today, tomorrow, saturday, 17/10"),
        departure: z.string().optional().describe("Departure time, e.g. 09:00; default the roadbook's last departure"),
      }),
    },
    async (args) => {
      const date = parseRideDay(args.date);
      if (!date) throw new Error(`"${args.date}" is not a day: give YYYY-MM-DD, or today, tomorrow, saturday, 17/10.`);
      const plan = await planRideFrom(store, args.roadbook, date, args.departure ?? null);
      const saved = store.findRide(args.roadbook)!;
      const departure = (args.departure && parseDeparture(args.departure)) || saved.departure || "09:00";
      return structuredResult({ roadbookId: saved.id, date, departure, plan }, plan);
    },
  );

  /**
   * Delete only once the rider said yes: in the client's dialog when it has one,
   * else in the chat, the model calling again with confirm.
   */
  async function confirmedDelete(
    question: string,
    confirm: boolean | undefined,
    tool: string,
    act: () => string,
    facts: Record<string, unknown>,
  ) {
    const result = (status: "deleted" | "not_deleted" | "confirmation_needed", message: string) =>
      structuredResult({ status, ...facts, message }, message);
    if (canElicit()) {
      const answer = await ask(deleteForm(question));
      return answer?.delete === true
        ? result("deleted", act())
        : result("not_deleted", "Not deleted: the rider said no.");
    }
    if (confirm !== true) {
      return result(
        "confirmation_needed",
        `${question}\nNothing deleted yet. Ask the rider this question; call ${tool} again with confirm true only if they say yes.`,
      );
    }
    return result("deleted", act());
  }

  const confirmInput = z
    .boolean()
    .optional()
    .describe("Only after the rider said yes to the question a first call returned, in clients without dialogs");

  server.registerTool(
    "deleteRoadbook",
    {
      description:
        "Delete a saved roadbook with its rides and notes, after the rider confirms (a dialog, or a question in the chat). Road ratings stay: they are about the roads. Only when the rider asks to delete it.",
      annotations: hintsOf("deleteRoadbook"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.deleteRoadbook,
      inputSchema: z.object({ roadbook: z.string().describe("Roadbook number or name"), confirm: confirmInput }),
    },
    async (args) => {
      const saved = roadbookOf(store, args.roadbook);
      return confirmedDelete(
        deleteRoadbookQuestion(store, saved),
        args.confirm,
        "deleteRoadbook",
        () => {
          store.deleteRide(saved.id);
          // This session's run no longer points to it.
          if (inHand === saved.id) inHand = null;
          if (lastSavedId === saved.id) {
            lastSavedId = null;
            syncRun();
          }
          return `Deleted roadbook #${saved.id} "${saved.name}".`;
        },
        { roadbookId: saved.id },
      );
    },
  );

  server.registerTool(
    "deleteRide",
    {
      description:
        "Delete one ride (a roadbook on a day), after the rider confirms. The roadbook and the ride's notes stay. To keep the ride but mark it called off, use cancelRide instead.",
      annotations: hintsOf("deleteRide"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.deleteRide,
      inputSchema: z.object({
        roadbook: z.string().describe("Roadbook number or name"),
        date: z.string().describe("Day of the ride: YYYY-MM-DD, 10/10, today, or a weekday"),
        confirm: confirmInput,
      }),
    },
    async (args) => {
      const found = rideOnDay(store, args.roadbook, args.date);
      return confirmedDelete(
        deleteRideQuestion(found),
        args.confirm,
        "deleteRide",
        () => {
          store.deleteRideDay(found.ride.id);
          return `Deleted the ride of ${found.date} from roadbook #${found.saved.id}.`;
        },
        { roadbookId: found.saved.id, date: found.date },
      );
    },
  );

  server.registerTool(
    "restoreRoadbook",
    {
      description:
        'Bring back an earlier version of a roadbook, listed under Versions in showRoadbook. The current design is kept as a version too, so nothing is lost. For "undo that change" or "go back to the original".',
      annotations: hintsOf("restoreRoadbook"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.restoreRoadbook,
      inputSchema: z.object({
        roadbook: z.string().describe("Roadbook number or name"),
        version: z.number().int().min(1).describe("Version to bring back"),
      }),
    },
    async (args) => {
      const saved = roadbookOf(store, args.roadbook);
      const now = restoreVersion(store, saved.id, args.version);
      const following = followingRides(store, saved.id);
      return structuredResult(
        { roadbookId: saved.id, restoredVersion: args.version, newVersion: now, followingRides: following || null },
        `Roadbook #${saved.id} is back to version ${args.version}, saved as version ${now}; the one it replaced is kept.${following ? ` ${following.replace(/ To keep one as it was: .*$/, " To keep one as it was: keepRoadbookVersion.")}` : ""}`,
      );
    },
  );

  server.registerTool(
    "copyRoadbook",
    {
      description:
        'Make a separate roadbook with the same design, recorded as a variant of the original, to change on its own: "copy 7 as Avesnois short". Changes to a roadbook otherwise happen in place.',
      annotations: hintsOf("copyRoadbook"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.copyRoadbook,
      inputSchema: z.object({
        roadbook: z.string().describe("Roadbook number or name"),
        name: z.string().optional().describe("Name of the copy"),
      }),
    },
    async (args) => {
      const saved = roadbookOf(store, args.roadbook);
      const id = copyRoadbook(store, saved.id, args.name);
      const name = store.findRide(String(id))!.name;
      return structuredResult(
        { sourceId: saved.id, roadbookId: id, name },
        `Copied roadbook #${saved.id} as #${id} "${name}".`,
      );
    },
  );

  server.registerTool(
    "cancelRide",
    {
      description:
        'Cancel a planned ride (a roadbook on a day): it stays in the list, shown as cancelled. For "I\'m not riding Saturday".',
      annotations: hintsOf("cancelRide"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.cancelRide,
      inputSchema: z.object({
        roadbook: z.string().describe("Roadbook number or name"),
        date: z.string().describe("Day of the ride: YYYY-MM-DD, 10/10, today, or a weekday"),
      }),
    },
    async (args) => {
      const found = rideOnDay(store, args.roadbook, args.date);
      store.cancelRide(found.ride.id);
      return structuredResult(
        { roadbookId: found.saved.id, rideDayId: found.ride.id, date: found.date, cancelled: true },
        `Cancelled the ride of ${found.date} from roadbook #${found.saved.id} "${found.saved.name}"; it stays in the list.`,
      );
    },
  );

  server.registerTool(
    "showRoadbook",
    {
      description:
        "Full view of one saved ride, as the rider sees it in the app: figures, road mix, time at 70+, daylight, fixed cameras, fuel and café stops, legs with names, main roads, times and ratings, map link and the itinerary text. Show it to the rider as is; do not rebuild it from other tools.",
      annotations: hintsOf("showRoadbook"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.showRoadbook,
      inputSchema: z.object({
        roadbook: z.string().describe("Roadbook number or name"),
        date: z
          .string()
          .optional()
          .describe("Day of one of its rides (YYYY-MM-DD, saturday): that ride, with the route it was ridden on"),
      }),
    },
    async (args) => {
      let ride: NonNullable<ReturnType<typeof store.findRide>>;
      if (args.date) {
        const found = rideOnDay(store, args.roadbook, args.date);
        ride = store.rideView(found.saved.id, found.ride.id)!;
      } else {
        const saved = store.findRide(args.roadbook);
        if (!saved) throw new Error(`No saved ride matches "${args.roadbook}". Call listRoadbooks.`);
        ride = saved;
      }
      const detail = formatRideDetail(ride, store);
      return structuredResult(
        {
          roadbookId: ride.id,
          name: ride.name,
          rideDate: ride.rideDate,
          departure: ride.departure,
          distanceKm: ride.distanceKm,
          ridingMinutes: ride.ridingMinutes,
          rating: ride.rating,
          detail,
        },
        detail,
      );
    },
  );

  server.registerTool(
    "keepRoadbookVersion",
    {
      description:
        'Keep a planned ride on the roadbook as it was before the last change: for a ride already settled when the rider changed the roadbook for later ones. "Keep Saturday\'s ride on the previous version". Rides already done always keep their route.',
      annotations: hintsOf("keepRoadbookVersion"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.keepRoadbookVersion,
      inputSchema: z.object({
        roadbook: z.string().describe("Roadbook number or name"),
        date: z.string().describe("Day of the planned ride: YYYY-MM-DD, saturday"),
      }),
    },
    async (args) => {
      const found = rideOnDay(store, args.roadbook, args.date);
      const version = store.keepPreviousVersion(found.ride.id);
      return structuredResult(
        { roadbookId: found.saved.id, date: found.date, version },
        `The ride of ${found.date} keeps roadbook #${found.saved.id} as it was (version ${version}).`,
      );
    },
  );

  server.registerTool(
    "showRoadbookMap",
    {
      description:
        "A picture of a saved ride, to show the rider: the route leg by leg, towns in riding order, planned stops with their arrival times, fixed speed cameras with their limits, km marks, scale and the ride's figures. Drawn from the ride's own data, no map background. Returns the image; show it as is. exportMarkdown and rides map also write it to a file.",
      annotations: hintsOf("showRoadbookMap"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.showRoadbookMap,
      inputSchema: z.object({ roadbook: z.string().describe("Roadbook number or name") }),
    },
    async (args) => {
      const ride = store.findRide(args.roadbook);
      if (!ride) throw new Error(`No saved ride matches "${args.roadbook}". Call listRoadbooks.`);
      const png = rideMapPng(ride);
      return {
        content: [
          { type: "image" as const, data: png.toString("base64"), mimeType: "image/png" },
          { type: "text" as const, text: `Map of roadbook #${ride.id} "${ride.name}".` },
        ],
        structuredContent: { roadbookId: ride.id, name: ride.name, mimeType: "image/png", bytes: png.length },
      };
    },
  );

  server.registerTool(
    "exportMarkdown",
    {
      description:
        "Write a saved ride as a Markdown document in the app's standard layout (figures, road mix, legs table, daylight, cameras, stops, itinerary), for versioning elsewhere. Returns the file path, and the document itself when asked.",
      annotations: hintsOf("exportMarkdown"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.exportMarkdown,
      inputSchema: z.object({
        roadbook: z.string().describe("Roadbook number or name"),
        file: z.string().optional().describe("Destination path; default exports/ in the project"),
        includeContent: z.boolean().optional().describe("Also return the Markdown text, default false"),
      }),
    },
    async (args) => {
      const ride = store.findRide(args.roadbook);
      if (!ride) throw new Error(`No saved ride matches "${args.roadbook}". Call listRoadbooks.`);
      const path = writeRideMarkdown(ride, args.file);
      const markdown = args.includeContent ? formatRideMarkdown(ride) : null;
      return structuredResult(
        { path, markdown },
        markdown ? `Markdown written: ${path}\n\n${markdown}` : `Markdown written: ${path}`,
      );
    },
  );

  server.registerTool(
    "addRideNote",
    {
      description:
        'During a ride: keep a note about the road just ridden, timed now, e.g. "last 10 min awesome" or "cobbles, never again". The note covers the minutes before it (default 10) and is placed on the road after the ride by reviewRide. Call it as soon as the rider says something about the road, with their words; no planning, no questions. Without a ride, it goes to the ride dated today, else the last saved one.',
      annotations: hintsOf("addRideNote"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.addRideNote,
      inputSchema: z.object({
        text: z.string().min(1).describe("The rider's words"),
        rating: z
          .number()
          .int()
          .min(0)
          .max(5)
          .optional()
          .describe("Only if the rider gave one: 0 never again, 5 loved"),
        minutesBack: z.number().int().min(1).max(120).optional().describe("Minutes the note covers, default 10"),
        roadbook: z.string().optional().describe("Roadbook number or name; default today's ride"),
      }),
    },
    async (args) => {
      const { note, ride } = addRideNote(store, { ...args, ride: args.roadbook });
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const end = Date.parse(note.createdAt);
      const window = `${clockAt(end - note.minutesBack * 60_000, timezone)}-${clockAt(end, timezone)}`;
      return structuredResult(
        {
          noteId: note.id,
          roadbookId: ride.id,
          rideName: ride.name,
          text: note.text,
          rating: note.rating,
          minutesBack: note.minutesBack,
          createdAt: note.createdAt,
          window,
        },
        `Noted #${note.id} on roadbook #${ride.id} "${ride.name}", ${window}. It will be reviewed after the ride.`,
      );
    },
  );

  server.registerTool(
    "reviewRide",
    {
      description:
        "After a ride: place its pending notes on the road. With gpxPath (a track recorded by any app, as a GPX file on this machine), each note lands on the road actually ridden, detours of 2 km or more from the plan are listed, and the moving pace is compared with the plan; without it, notes are placed on the plan by elapsed time (approximate). Returns the stretches with a proposed rating each. Show the review as returned and ask the rider to confirm or change the ratings; then call again with decisions to store them. Stored road ratings steer future planning (0-1 avoided, 4-5 preferred).",
      annotations: hintsOf("reviewRide"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.reviewRide,
      inputSchema: z.object({
        roadbook: z
          .string()
          .optional()
          .describe("Roadbook number or name; default the ride of the latest pending note"),
        gpxPath: z.string().optional().describe("Path of the recorded track on this machine"),
        decisions: z
          .array(
            z.object({
              noteId: z.number().int(),
              rating: z.number().int().min(0).max(5).optional().describe("Omit to keep the proposed rating"),
              dismiss: z.boolean().optional().describe("Drop the note without rating a road"),
            }),
          )
          .optional()
          .describe("The rider's confirmed ratings, after a first call without decisions"),
      }),
    },
    async (args) => {
      if (args.decisions) {
        const results = applyReview(store, args.decisions);
        return structuredResult(
          { status: "applied", roadbookId: null, track: null, detours: [], notes: [], results },
          results.join("\n"),
        );
      }
      const ride = rideToReview(store, args.roadbook, args.gpxPath ? readTrackOrigin(args.gpxPath) : null);
      const review = await reviewRide(store, ride, {
        track: args.gpxPath ? readTrack(args.gpxPath) : undefined,
        trackPath: args.gpxPath,
      });
      const shown = (status: "review" | "answered" | "form_closed", results: string[], readable: string) =>
        structuredResult(
          {
            status,
            roadbookId: review.ride.id,
            track: review.track,
            detours: review.detours,
            notes: review.notes.map(({ note, placement, problem }) => ({
              noteId: note.id,
              text: note.text,
              rating: note.rating,
              placement: placement && {
                road: placement.road,
                from: placement.from,
                to: placement.to,
                window: placement.window,
                km: placement.km,
                approximate: placement.approximate,
                proposedRating: placement.proposedRating,
              },
              problem,
            })),
            results,
          },
          readable,
        );
      const form = canElicit() ? reviewForm(review) : null;
      if (!form) return shown("review", [], formatReview(review));
      // The rider rates in the client's form; the model never rates on their behalf.
      const answer = await ask(form);
      if (!answer) {
        return shown(
          "form_closed",
          [],
          `${formatReview(review)}\n\nThe rider closed the form: nothing stored, the notes stay pending. Do not rate them yourself.`,
        );
      }
      const stored = applyReview(store, reviewDecisions(review, answer));
      return shown(
        "answered",
        stored,
        `${formatReview(review)}\n\nThe rider's answers:\n${stored.join("\n") || "nothing rated"}`,
      );
    },
  );

  server.registerTool(
    "rateRide",
    {
      description:
        "Rate a roadbook after riding it, one of its legs, or (with day) how a ride went: 0 (never again) to 5 (loved), with the rider's words. The narrowest rating steers later plans: a stretch over a leg over a roadbook. A roadbook rating judges the loop: rated 4-5 it lifts its roads; rated 0-1 the rider is asked whether the roads or the way the loop was put together were bad (a dialog, or call again with scope); with scope roads its legs are rated too and avoided, with scope loop its roads stay usable and loops much like it are not proposed again. For part of a road, rateStretch is more precise. Use the rider's own rating; ask when they gave none.",
      annotations: hintsOf("rateRide"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.rateRide,
      inputSchema: z.object({
        roadbook: z.string().describe("Roadbook number or name"),
        rating: z.number().int().min(0).max(5).describe("0 never again, 5 loved"),
        leg: z.number().int().min(1).optional().describe("Leg number, to rate one leg instead of the whole ride"),
        day: z
          .string()
          .optional()
          .describe(
            "Day of a ride (YYYY-MM-DD, saturday), to rate how that day went (weather, traffic, company) rather than the roads; it never marks a road",
          ),
        note: z.string().optional().describe("The rider's words, kept with the rating"),
        scope: z
          .enum(["roads", "loop"])
          .optional()
          .describe("For a roadbook rated 0-1: the roads were bad, or the way the loop was put together"),
      }),
    },
    async (args) => {
      const ride = store.findRide(args.roadbook);
      if (!ride) throw new Error(`No saved ride matches "${args.roadbook}". Call listRoadbooks.`);
      const note = args.note?.trim() || null;
      const rated = (
        facts: {
          target: "ride_day" | "leg" | "roadbook";
          rating: number | null;
          leg: number | null;
          date: string | null;
        },
        message: string,
        status: "rated" | "scope_needed" | "cancelled" = "rated",
      ) => structuredResult({ status, roadbookId: ride.id, ...facts, message }, message);
      if (args.day !== undefined && args.leg === undefined) {
        const found = rideOnDay(store, args.roadbook, args.day);
        store.rateRideDay(found.ride.id, args.rating, note);
        return rated(
          { target: "ride_day", rating: args.rating, leg: null, date: found.date },
          `Rated the ride of ${found.date} on roadbook #${ride.id} ${args.rating}/5; the roads keep their own rating.`,
        );
      }
      if (args.leg !== undefined) {
        if (!store.rateLeg(ride.id, args.leg, args.rating, note)) {
          throw new Error(`Roadbook #${ride.id} has no leg ${args.leg}; it has legs 1 to ${ride.legs.length}.`);
        }
        context.ratedRoads = undefined;
        const leg = ride.legs.find((l) => l.seq === args.leg)!;
        return rated(
          { target: "leg", rating: args.rating, leg: leg.seq, date: null },
          `Rated leg ${leg.seq} (${leg.from} -> ${leg.to}) of #${ride.id} "${ride.name}" ${args.rating}/5.`,
        );
      }
      let scope = args.scope;
      if (args.rating <= 1 && !scope) {
        // What was bad is the rider's to say: in the client's dialog, else in the chat.
        if (!canElicit()) {
          return rated(
            { target: "roadbook", rating: null, leg: null, date: null },
            `Not rated yet. ${scopeQuestion(ride.name)} Ask the rider, then call rateRide again with scope "roads" or "loop".`,
            "scope_needed",
          );
        }
        const answer = await ask(scopeForm(scopeQuestion(ride.name)));
        if (!answer) {
          return rated(
            { target: "roadbook", rating: null, leg: null, date: null },
            "Not rated: the rider closed the question.",
            "cancelled",
          );
        }
        scope = answer.roads === true ? "roads" : "loop";
      }
      const done = rateRoadbook(store, ride, args.rating, note, scope);
      // The next routed trip of this session must see the new rating.
      context.ratedRoads = undefined;
      return rated({ target: "roadbook", rating: args.rating, leg: null, date: null }, done);
    },
  );

  server.registerTool(
    "rateStretch",
    {
      description:
        'Rate a stretch of road the rider rode, outside any roadbook: "Rue de Longuesault from Ere to Hollain was very nice, 5". Routes it without motorways from the two places (and any via), and stores a road rating that steers later plans (0-1 avoided, 4-5 sought out); no roadbook or ride is created. Show the rider the length, roads and map link it returns so they can check it is the road they rode. Use the rider\'s own rating and words; ask when they gave no rating. For a whole ride, save it and use rateRide instead.',
      annotations: hintsOf("rateStretch"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.rateStretch,
      inputSchema: z.object({
        from: z.string().describe('Where the stretch starts: an address with its village, a town, or "lat,lon"'),
        to: z.string().describe("Where it ends, the same way"),
        via: z.array(z.string()).optional().describe("Places between, when the router could take another road"),
        rating: z.number().int().min(0).max(5).describe("0 never again, 5 loved"),
        note: z.string().optional().describe("The rider's words, kept with the rating"),
      }),
    },
    async (args) => {
      const { id, text: summary } = await rateStretch(store, {
        from: args.from,
        to: args.to,
        via: args.via,
        rating: args.rating,
        reason: args.note?.trim() || null,
      });
      // The next routed trip of this session must see the new rating.
      context.ratedRoads = undefined;
      return structuredResult({ stretchId: id, rating: args.rating, summary }, summary);
    },
  );

  // For clients without slash commands (Codex) and for "what can you do?".
  server.registerTool(
    "capabilities",
    {
      description:
        "Everything agentMotoride does, grouped by moment (plan, ride day, on the road, after the ride, library, settings), with what to say for each and the Claude Code shortcut. Call it when the rider asks what the app can do or how to do something, and show it as returned.",
      annotations: hintsOf("capabilities"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.capabilities,
      inputSchema: z.object({}),
    },
    async () => {
      const guide = formatForClients();
      return structuredResult({ guide }, guide);
    },
  );

  server.registerTool(
    "listRatedRoads",
    {
      description:
        "Every rating that steers planning: roadbooks and legs rated, and stretches rated directly or from reviewed notes, each stretch with its id (for deleteStretchRating).",
      annotations: hintsOf("listRatedRoads"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.listRatedRoads,
      inputSchema: z.object({}),
    },
    async () => {
      const summary = formatRatedRoads(store);
      const rides = store.listRides();
      return structuredResult(
        {
          roadbooks: rides
            .filter((r) => r.rating !== null)
            .map((r) => ({ id: r.id, name: r.name, rating: r.rating, notes: r.notes })),
          legs: rides.flatMap((r) =>
            r.legs
              .filter((l) => l.rating !== null)
              .map((l) => ({ roadbookId: r.id, leg: l.seq, from: l.from, to: l.to, rating: l.rating, notes: l.notes })),
          ),
          stretches: store.listRoadRatings().map((r) => ({
            id: r.id,
            road: r.road,
            rating: r.rating,
            reason: r.reason,
            approximate: r.approximate,
            roadbookId: r.rideId,
          })),
          summary,
        },
        summary,
      );
    },
  );

  server.registerTool(
    "deleteStretchRating",
    {
      description:
        "Remove a stretch rating (id from listRatedRoads), e.g. one rated by mistake, after the rider confirms (a dialog, or a question in the chat).",
      annotations: hintsOf("deleteStretchRating"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.deleteStretchRating,
      inputSchema: z.object({
        id: z.number().int().describe("Stretch id, from listRatedRoads"),
        confirm: confirmInput,
      }),
    },
    async (args) => {
      const stretch = store.listRoadRatings().find((r) => r.id === args.id);
      if (!stretch) throw new Error(`No stretch rating #${args.id}. Call listRatedRoads.`);
      return confirmedDelete(
        `Remove the rating ${stretch.rating}/5 of ${stretch.road}?`,
        args.confirm,
        "deleteStretchRating",
        () => {
          store.deleteRoadRating(args.id);
          context.ratedRoads = undefined;
          return `Removed stretch rating #${args.id}.`;
        },
        { stretchId: args.id },
      );
    },
  );

  const page = z.number().int().min(1).optional().describe("Page to show, 20 lines each (default 1)");

  server.registerTool(
    "listRoadbooks",
    {
      description:
        'The rider\'s roadbooks (saved loops and trips), newest first, 20 per page: number, name, distance, time, how many rides and the next planned date, rating. The last line says the page and how to get the next one: call again with that page when the rider asks for more. The number is what the rider calls "ride 7".',
      annotations: hintsOf("listRoadbooks"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.listRoadbooks,
      inputSchema: z.object({ page }),
    },
    async (args) => {
      const listed = store.listRoadbooks(args.page ?? 1);
      return structuredResult(
        {
          page: listed.page,
          pages: listed.pages,
          total: listed.total,
          roadbooks: listed.items.map(({ roadbook: r, rides, nextDate }) => ({
            id: r.id,
            name: r.name,
            parentId: r.parentId,
            distanceKm: r.distanceKm,
            ridingMinutes: r.ridingMinutes,
            rides,
            nextDate,
            rating: r.rating,
          })),
        },
        formatRoadbookPage(listed, (n) => `call listRoadbooks with page ${n}`),
      );
    },
  );

  server.registerTool(
    "listRecordedRides",
    {
      description:
        "The rides the rider recorded with the MotoRide app and uploaded to this server (not planned rides: listRides and listRoadbooks are those), latest first: id, name, date, distance, points, the roadbook it followed. Use it for 'my last ride', 'the ride I recorded', 'the track I uploaded'.",
      annotations: hintsOf("listRecordedRides"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.listRecordedRides,
      inputSchema: z.object({}),
    },
    async () => {
      const rides = store.listRecordedRides();
      const structured = {
        rides: rides.map((r) => ({
          id: r.id,
          name: r.name,
          startedAt: r.startedAt,
          distanceKm: r.distanceKm,
          points: r.points,
          roadbook: r.roadbook,
        })),
      };
      if (!rides.length)
        return structuredResult(
          structured,
          "No recorded ride in this library. The MotoRide app uploads one from the end of a ride or from My rides, to the rider's server.",
        );
      return structuredResult(
        structured,
        rides
          .map(
            (r) =>
              `${r.id}: "${r.name}", ${r.distanceKm} km, ${r.startedAt.slice(0, 16).replace("T", " ")} UTC, ${r.points} points${r.roadbook ? `, followed roadbook #${r.roadbook.id} "${r.roadbook.name}"` : ", no roadbook of this library"}`,
          )
          .join("\n"),
      );
    },
  );

  server.registerTool(
    "getRecordedRide",
    {
      description:
        "Analyse an actual ride uploaded from MobileMotoRide, even a free ride without a roadbook. Returns metadata and full-track extrema with the GPS point, timestamp and sensor readings (speed, altitude, estimated lean, lateral g, braking/acceleration and turn rate). Includes a separate GPS-path lean reanalysis with quality, peaks and disagreement flags; the original estimates and GPX stay unchanged. Neither estimate directly measures roll or proves a skid. Missing readings are null. To inspect the track around a peak, request a bounded page of original samples with offset and limit.",
      annotations: hintsOf("getRecordedRide"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.getRecordedRide,
      inputSchema: z.object({
        ride: z.string().optional().describe("Recorded ride id, or a unique part of its id or name; default latest"),
        offset: z.number().int().min(0).optional().describe("Zero-based sample offset, default 0"),
        limit: z
          .number()
          .int()
          .min(0)
          .max(200)
          .optional()
          .describe("Number of original samples to return, default 0 (summary only)"),
      }),
    },
    async (args) => structuredResult(recordedRideDetails(store, args.ride, args.offset, args.limit)),
  );

  server.registerTool(
    "exportRecordedRideGpx",
    {
      description:
        "Read the original uploaded recorded GPX (not a planned route), including all telemetry and unknown extensions, for any recorded ride including free rides. Returns text, not a path on the server. For large rides copy each chunk's gpx text exactly and request nextOffset with the returned rideId as ride until nextOffset is null. Verify sha256 is unchanged across calls; concatenate without separators.",
      annotations: hintsOf("exportRecordedRideGpx"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.exportRecordedRideGpx,
      inputSchema: z.object({
        ride: z.string().optional().describe("Recorded ride id, or a unique part of its id or name; default latest"),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("UTF-16 code-unit offset, default 0; use previous nextOffset"),
        maxChars: z
          .number()
          .int()
          .min(2)
          .max(32768)
          .optional()
          .describe("Maximum chunk length, default 8192 UTF-16 code units"),
      }),
    },
    async (args) => structuredResult(recordedGpxChunk(store, args.ride, args.offset, args.maxChars)),
  );

  server.registerTool(
    "reviewRecordedRide",
    {
      description:
        "Compares a recorded, uploaded ride (latest by default) with the roadbook it followed and lists the speed limits the roadbook only guessed that look too high, because the rider held a steady lower speed there (a speed never raises a limit, and posted or sign limits are never questioned). Show the list exactly as returned and ask the rider which to confirm or reject; never decide for them. Then call again with decisions, all of the rider's answers in one call (the numbers change once some are kept): a confirmed limit replaces the guess on that road in the roadbook file for the phone, which the phone's refresh makes again (refreshRoadbook is not needed: it updates the saved ride's route, weather, cameras and stops, not the phone's file); a rejected one is not proposed again.",
      annotations: hintsOf("reviewRecordedRide"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.reviewRecordedRide,
      inputSchema: z.object({
        ride: z.string().optional().describe("Recorded ride id, or a part of its id or name; default the latest"),
        decisions: z
          .array(
            z.object({
              n: z.number().int().min(1).describe("The proposal's number in the list"),
              action: z.enum(["confirm", "reject"]),
              kmh: z
                .number()
                .int()
                .optional()
                .describe("Another usual limit (30, 50, 60, 70, 80, 90) than the proposed one, lower than the guess"),
            }),
          )
          .optional()
          .describe("The rider's answers, after a first call without decisions"),
      }),
    },
    async (args) => {
      if (!store.listRecordedRides().length) {
        return structuredResult(
          { status: "no_recorded_ride", ride: null, roadbook: null, proposals: [], results: [] },
          "No recorded ride in this library. The MotoRide app uploads one to the rider's server.",
        );
      }
      const review = await reviewRecordedRide(store, args.ride);
      const shown = (status: "review" | "applied", results: string[], readable: string) =>
        structuredResult(recordedReviewFacts(status, review, results), readable);
      if (!args.decisions) return shown("review", [], formatRecordedReview(review));
      const results = applyProposalDecisions(store, review, args.decisions);
      return shown("applied", results, results.join("\n"));
    },
  );

  server.registerTool(
    "listRides",
    {
      description:
        "The rider's rides (a roadbook on a day), latest date first, rides with no date yet last, 20 per page: date, weekday, departure, roadbook number and name, distance, time, status (planned, ridden, cancelled). The last line says the page and how to get the next one: call again with that page when the rider asks for more. Use the roadbook number with showRoadbook and the other ride tools.",
      annotations: hintsOf("listRides"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.listRides,
      inputSchema: z.object({ page }),
    },
    async (args) => {
      const listed = store.listRideDays(args.page ?? 1);
      return structuredResult(
        {
          page: listed.page,
          pages: listed.pages,
          total: listed.total,
          rides: listed.items.map((d) => ({
            id: d.id,
            roadbookId: d.roadbookId,
            name: d.name,
            rideDate: d.rideDate,
            departure: d.departure,
            status: d.status,
            stale: d.stale,
            passed: d.passed,
            distanceKm: d.distanceKm,
            ridingMinutes: d.ridingMinutes,
            rating: d.rating,
          })),
        },
        formatRideDayPage(listed, (n) => `call listRides with page ${n}`),
      );
    },
  );

  // Read-only documents the rider can attach (in Claude Code: @ then ride:).
  server.registerResource(
    "library",
    "ride://library",
    {
      title: "Roadbooks",
      description: "The rider's newest roadbooks, 20 at most; listRoadbooks pages through the rest",
      mimeType: "text/plain",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "text/plain",
          text: formatRoadbookPage(store.listRoadbooks(1), (n) => `call listRoadbooks with page ${n}`),
        },
      ],
    }),
  );
  server.registerResource(
    "ride",
    new ResourceTemplate("ride://ride/{id}", {
      // The newest 20 offered for attaching; any other number opens by its address.
      list: async () => ({
        resources: store.listRoadbooks(1).items.map(({ roadbook: r }) => ({
          uri: `ride://ride/${r.id}`,
          name: `#${r.id} ${r.name}`,
          mimeType: "text/plain",
        })),
      }),
    }),
    { title: "Roadbook", description: "Everything stored about one roadbook and its rides", mimeType: "text/plain" },
    async (uri, { id }) => {
      const ride = store.findRide(String(id));
      if (!ride) throw new Error(`No roadbook #${String(id)}`);
      return { contents: [{ uri: uri.href, mimeType: "text/plain", text: formatRideDetail(ride, store) }] };
    },
  );
  server.registerResource(
    "rated-roads",
    "ride://roads/rated",
    {
      title: "Rated roads",
      description: "Rides, legs and road stretches the rider rated: 0-1 avoided, 4-5 sought out",
      mimeType: "text/plain",
    },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/plain", text: formatRatedRoads(store) }] }),
  );

  const RULES = `Use the agentMotoride tools for every lookup, never shell commands or web search. The settings below are the rider's defaults; when the request changes one (motorways allowed, other targets, repeats allowed), apply it with rideSettings before planning. Answer in plain text as laid out above, never JSON. Before presenting an itinerary, call checkItinerary and fix what it reports once. End an itinerary with one line "Route: <routeId>" naming the routed trip it describes, so the ride can be saved later. Save only when the rider asks, with saveRoadbook and that routeId.`;
  const userMessage = (text: string) => ({
    messages: [{ role: "user" as const, content: { type: "text" as const, text } }],
  });
  /** Guidance for working on a saved ride: its data plus the rules for edits and questions. */
  const editText = (saved: ReturnType<typeof store.findRide> & object, change: string) => {
    // From here, saving changes this roadbook in place.
    inHand = saved.id;
    context.lineage.add(saved.id);
    const data = {
      roadbookId: saved.id,
      name: saved.name,
      lastPlannedFor: saved.rideDate,
      departure: saved.departure,
      distanceKm: saved.distanceKm,
      ridingMinutes: saved.ridingMinutes,
      waypoints: saved.waypoints,
      roundTrip: saved.roundTrip,
      legs: saved.legs.map((l) => ({
        leg: l.seq,
        from: l.from,
        to: l.to,
        fromCoords: l.fromCoords,
        toCoords: l.toCoords,
        distanceKm: l.distanceKm,
        mainRoads: l.mainRoads,
        rating: l.rating,
        notes: l.notes,
      })),
      rating: saved.rating,
      notes: saved.notes,
      originalRequest: saved.request,
    };
    return planText(
      `${change}\n\nThis concerns roadbook #${saved.id} "${saved.name}". Work from its waypoints rather than searching for a new area. If the message asks for a change or a new date, route the ride again with calculateTrip, check the weather for that day, and apply the change, keeping everything else. If it is only a question, answer it from this data and the tools. Overlap with this ride is expected; use rideSettings to allow repeats if the duplicate check objects.\n${JSON.stringify(data)}`,
    );
  };
  const planText = (request: string, rules = RULES) =>
    `${SYSTEM_CORE}\n\n${rules}\n\n---\n\nRider's request: ${request}\n\n${settingsText()}`;
  /** The guidance for a new ride: with API scouts off, how to scout with subagents. */
  const newRideText = (request: string) => {
    // A new ride is saved as a new roadbook, not over the last one.
    inHand = null;
    return planText(request, scoutsOff ? `${RULES}\n\n${CLIENT_SCOUTS}` : RULES);
  };

  // Clients without prompt support (Codex) cannot use the slash commands below;
  // this tool hands them the same text on request.
  server.registerTool(
    "planningGuide",
    {
      description:
        "The full planning guidance for a new ride (how to search, what to check, how to lay out the itinerary), with the rider's request and current settings. Call it first whenever the rider asks for a new ride in plain words, whatever the client; then follow it. Not needed after the plan-ride command, which carries the same text. With a saved ride id, returns the guidance for editing that ride instead.",
      annotations: hintsOf("planningGuide"),
      outputSchema: RIDE_OUTPUT_SCHEMAS.planningGuide,
      inputSchema: z.object({
        request: z.string().describe("What the rider asked for, verbatim"),
        roadbook: z.string().optional().describe("Roadbook number or name, when the request is about an existing ride"),
      }),
    },
    async (args) => {
      if (args.roadbook) {
        const saved = store.findRide(args.roadbook);
        if (!saved) throw new Error(`No saved ride matches "${args.roadbook}". Call listRoadbooks.`);
        const guide = editText(saved, args.request);
        return structuredResult({ guide, roadbookId: saved.id }, guide);
      }
      requests.push(args.request);
      usage.turns++;
      syncRun();
      const guide = newRideText(args.request);
      return structuredResult({ guide, roadbookId: null }, guide);
    },
  );

  // Prompts become slash commands in Claude Code (/mcp__ride__<name>). They are
  // text only: the client's model reads them and decides which tools to call.
  server.registerPrompt(
    "plan-ride",
    {
      title: "Plan a motorcycle ride",
      description: "Plan a one-day ride with the agentMotoride tools: what the rider wants, in one sentence.",
      argsSchema: { request: z.string().describe("e.g. this Saturday, no rain, under 250 km, winding roads") },
    },
    ({ request }) => {
      requests.push(request);
      usage.turns++;
      syncRun();
      return userMessage(newRideText(request));
    },
  );

  server.registerPrompt(
    "commute",
    {
      title: "Plan a practical trip",
      description:
        "Point to point, quickest sensible route, motorways permitted, with weather and traffic for the departure.",
      argsSchema: {
        destination: z.string().describe("Where to, e.g. Rue de la Loi, Brussels"),
        when: z.string().describe("Day and time, e.g. Monday 08:00, or 'arrive by 9:00 Monday'"),
        from: z.string().optional().describe("Start, default the rider's home"),
      },
    },
    ({ destination, when, from }) => {
      const request = `Practical trip${from ? ` from ${from}` : ""} to ${destination}, ${when}. Motorways permitted for this trip (set it with rideSettings). Give the route, distance, time with and without traffic, weather for the travel hours, arrival time and the map link.`;
      requests.push(request);
      usage.turns++;
      syncRun();
      return userMessage(planText(request));
    },
  );

  server.registerPrompt(
    "edit-roadbook",
    {
      title: "Edit a saved ride",
      description: "Load a saved ride and apply a change: new date, longer, skip a town, or just a question about it.",
      argsSchema: {
        roadbook: z.string().describe("Roadbook number or name"),
        change: z.string().describe("What to change or ask"),
      },
    },
    ({ roadbook, change }) => {
      const saved = store.findRide(roadbook);
      if (!saved) return userMessage(`No saved ride matches "${roadbook}". Call listRoadbooks to see the library.`);
      const request = editText(saved, change);
      requests.push(`edit #${saved.id}: ${change}`);
      usage.turns++;
      syncRun();
      return userMessage(request);
    },
  );

  server.registerPrompt(
    "save-roadbook",
    {
      title: "Save the current itinerary",
      description: "Store the itinerary on the table in the library, under a name.",
      argsSchema: { name: z.string().optional().describe("Ride name, default the itinerary's own") },
    },
    ({ name }) =>
      userMessage(
        `Save the itinerary currently on the table with saveRoadbook: routeId from its "Route:" line${name ? `, name "${name}"` : ""}, the ride date and departure it states, the itinerary text as shown, and the request it answered. Then confirm the saved id. If no itinerary is on the table, say so.`,
      ),
  );

  server.registerPrompt(
    "export-gpx",
    {
      title: "Export GPX",
      description: "GPX file of the current itinerary or of a saved ride, for a GPS app.",
      argsSchema: {
        roadbook: z.string().optional().describe("Roadbook number or name; default the itinerary on the table"),
      },
    },
    ({ roadbook }) =>
      userMessage(
        roadbook
          ? `Export saved ride "${roadbook}" as GPX with exportGpx (find its id with listRoadbooks if needed) and give the file path.`
          : `Export the itinerary on the table as GPX with exportGpx, using the routeId from its "Route:" line, and give the file path.`,
      ),
  );

  server.registerPrompt(
    "show-roadbook",
    {
      title: "Show a saved ride",
      description: "Everything stored about one ride: figures, daylight, cameras, stops, legs, itinerary.",
      argsSchema: { roadbook: z.string().describe("Roadbook number or name") },
    },
    ({ roadbook }) =>
      userMessage(
        `Call showRoadbook for "${roadbook}" and show the result to the rider exactly as returned, in a code block, without reformatting or summarising it.`,
      ),
  );

  server.registerPrompt(
    "export-md",
    {
      title: "Export a ride as Markdown",
      description: "The ride's standard Markdown document, written to a file and shown.",
      argsSchema: {
        roadbook: z.string().describe("Roadbook number or name"),
        file: z.string().optional().describe("Destination path"),
      },
    },
    ({ roadbook, file }) =>
      userMessage(
        `Call exportMarkdown for "${roadbook}"${file ? ` with file "${file}"` : ""} and includeContent true. Tell the rider the path, then show the document exactly as returned, without reformatting.`,
      ),
  );

  server.registerPrompt(
    "today",
    {
      title: "Ride-day briefing",
      description: "Weather now, daylight, traffic, stops checked against opening hours, go or no-go for a saved ride.",
      argsSchema: { roadbook: z.string().optional().describe("Roadbook number or name; default the next dated ride") },
    },
    ({ roadbook }) =>
      userMessage(
        `Call rideBriefing${roadbook ? ` for "${roadbook}"` : ""} and show the result exactly as returned, in a code block. Then, in one or two sentences, say what you would do about any NO-GO or caution lines (a later departure, a different stop, another day), without calling other tools unless the rider asks.`,
      ),
  );

  server.registerPrompt(
    "refresh",
    {
      title: "Refresh a saved ride",
      description: "Recompute a ride's figures, weather, cameras, stops and stop plan, without changing the ride.",
      argsSchema: { roadbook: z.string().describe("Roadbook number or name") },
    },
    ({ roadbook }) =>
      userMessage(
        `Call refreshRoadbook for "${roadbook}" and show the result exactly as returned, in a code block. Do not ask questions first and do not replan anything: a refresh keeps the ride as it is.`,
      ),
  );

  server.registerPrompt(
    "note",
    {
      title: "Note about the road just ridden",
      description: 'During the ride: "last 10 min awesome", "cobbles, never again". Reviewed after the ride.',
      argsSchema: { text: z.string().describe("What you want to remember about the last minutes") },
    },
    ({ text: note }) =>
      userMessage(
        `Call addRideNote with text "${note}" (a rating 0-5 only if these words give one explicitly) and confirm in one line. Nothing else.`,
      ),
  );

  server.registerPrompt(
    "review",
    {
      title: "Review a ride you rode",
      description:
        "Place your ride notes on the road ridden (recorded GPX track) or on the plan, then confirm ratings.",
      argsSchema: {
        gpxPath: z.string().optional().describe("Recorded track, GPX file on this machine"),
        roadbook: z.string().optional().describe("Roadbook number or name; default the ride with pending notes"),
      },
    },
    ({ gpxPath, roadbook }) =>
      userMessage(
        `Call reviewRide${roadbook ? ` for ride "${roadbook}"` : ""}${gpxPath ? ` with gpxPath "${gpxPath}"` : " without a track"} and show the result exactly as returned, in a code block. Then ask me to confirm the proposed ratings, change any, or dismiss notes. When I answer, call reviewRide again with the decisions and show what was stored.`,
      ),
  );

  server.registerPrompt(
    "list-rides",
    {
      title: "List rides",
      description: "The rider's rides by date, latest first, 20 per page.",
      argsSchema: { page: z.string().optional().describe("Page number, default 1") },
    },
    ({ page }) => userMessage(`Call listRides with page ${Number(page) || 1} and show the result as is.`),
  );

  server.registerPrompt(
    "plan-from",
    {
      title: "Plan a ride from a roadbook",
      description: "A ride from a saved roadbook on a day, without copying it: forecast, stops, verdict, links.",
      argsSchema: {
        roadbook: z.string().describe("Roadbook number or name"),
        day: z.string().describe("e.g. saturday, tomorrow, 2026-10-17"),
        time: z.string().optional().describe("Departure, e.g. 9:30"),
      },
    },
    ({ roadbook, day, time }) =>
      userMessage(
        `Call planRide with roadbook ${JSON.stringify(roadbook)}, date ${JSON.stringify(day)}${time ? `, departure ${JSON.stringify(time)}` : ""}, and show the result as is.`,
      ),
  );

  server.registerPrompt(
    "rate",
    {
      title: "Rate a roadbook",
      description: "Rate a saved roadbook 0 (never again) to 5 (loved), with your words: it steers later plans.",
      argsSchema: {
        roadbook: z.string().describe("Roadbook number or name"),
        rating: z.string().describe("0 to 5"),
        note: z.string().optional().describe("Your words, e.g. superb, Col de Rousset empty"),
      },
    },
    ({ roadbook, rating, note }) =>
      userMessage(
        `Call rateRide with ride ${JSON.stringify(roadbook)}, rating ${Number(rating)}${note ? `, note ${JSON.stringify(note)}` : ""}, and show the result.`,
      ),
  );

  server.registerPrompt(
    "rate-stretch",
    {
      title: "Rate a stretch of road",
      description: "Rate a stretch you rode, from its two ends, without a roadbook.",
      argsSchema: {
        from: z.string().describe('Where it starts: an address with its village, a town, or "lat,lon"'),
        to: z.string().describe("Where it ends"),
        rating: z.string().describe("0 to 5"),
        note: z.string().optional().describe("Your words"),
      },
    },
    ({ from, to, rating, note }) =>
      userMessage(
        `Call rateStretch with from ${JSON.stringify(from)}, to ${JSON.stringify(to)}, rating ${Number(rating)}${note ? `, note ${JSON.stringify(note)}` : ""}. Show the result with its map link and ask the rider to check it is the road they rode.`,
      ),
  );

  server.registerPrompt(
    "list-roadbooks",
    {
      title: "List roadbooks",
      description: "The rider's saved loops and trips, newest first, 20 per page.",
      argsSchema: { page: z.string().optional().describe("Page number, default 1") },
    },
    ({ page }) => userMessage(`Call listRoadbooks with page ${Number(page) || 1} and show the result as is.`),
  );

  server.registerPrompt(
    "help",
    {
      title: "What the ride server can do",
      description: "Everything agentMotoride does, what to say and the shortcuts, no tool call.",
      argsSchema: {},
    },
    () =>
      userMessage(`Show the rider this text as is, without calling any tool:

${formatForClients()}

Attach a roadbook with @ in the prompt: @ride:ride://library, @ride:ride://ride/<id>, @ride:ride://roads/rated.
From the terminal: npm run rides -- help.

Current settings:
${settingsText()}`),
  );

  return { server, context, runId, setHome, restoreHome };
}
