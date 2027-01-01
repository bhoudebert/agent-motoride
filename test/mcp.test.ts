import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { addRideNote } from "../src/feedback.ts";
import { keepRide } from "../src/recordedRides.ts";
import { routeCells } from "../src/geometry.ts";
import { DEFAULT_PREFERENCES } from "../src/preferences.ts";
import { copyRoadbook } from "../src/library.ts";
import { Store } from "../src/store.ts";
import { bentLine, encodePolyline } from "./helpers/polyline.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const shapes = [encodePolyline(bentLine({ lat: 50.4, lon: 3 }, { lat: 50.6, lon: 3 }, 200))];

/** A library with one ride ridden today and one note left during it. */
function library(): string {
  const path = join(mkdtempSync(join(tmpdir(), "ride-mcp-")), "rides.db");
  const store = new Store(path);
  const today = new Intl.DateTimeFormat("en-CA").format(Date.now());
  const id = store.saveRide({
    name: "Straight north",
    parentId: null,
    home: "Lille",
    rideDate: today,
    departure: "09:00",
    distanceKm: 22.2,
    ridingMinutes: 30,
    waypoints: ["Lille", "Cassel"],
    roundTrip: false,
    speedLimits: {},
    preferences: DEFAULT_PREFERENCES,
    request: "test",
    itinerary: "text",
    mapsUrl: "https://maps",
    cells: routeCells(shapes),
    shapes,
    centerLat: 50.5,
    centerLon: 3,
    usage: null,
    extras: null,
    legs: [
      {
        seq: 1,
        from: "Lille",
        to: "Cassel",
        fromCoords: "50.4,3",
        toCoords: "50.6,3",
        distanceKm: 22.2,
        ridingMinutes: 30,
        mainRoads: [],
      },
    ],
  });
  addRideNote(store, { ride: String(id), text: "last 10 min awesome", at: new Date(`${today}T09:20:00`) });
  store.close();
  return path;
}

async function connect(db: string, elicitation: boolean, extra: Record<string, string> = {}) {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", RIDE_DB: db, RIDE_SCOUTS: "0", ...extra };
  const client = new Client({ name: "test", version: "0" }, { capabilities: elicitation ? { elicitation: {} } : {} });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "./test/helpers/fakePreload.ts", "src/mcp.ts"],
      cwd: root,
      env,
      stderr: "pipe",
    }),
  );
  return client;
}

const textOf = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0]!.text;

test("mcp: the review asks the rider in a form and stores their answer", async () => {
  const db = library();
  const client = await connect(db, true);
  const asked: unknown[] = [];
  client.setRequestHandler(ElicitRequestSchema, async (request) => {
    asked.push(request.params);
    return { action: "accept", content: { rating_1: 4, dismiss_1: false } };
  });
  try {
    const result = textOf(await client.callTool({ name: "reviewRide", arguments: { roadbook: "1" } }));
    const form = asked[0] as { message: string; requestedSchema: { properties: Record<string, { default?: number }> } };
    assert.match(form.message, /Rate the roads of roadbook #1/);
    assert.equal(form.requestedSchema.properties.rating_1!.default, 5, "proposal from 'awesome' filled in");
    assert.match(result, /The rider's answers:\nRated 4:/);
  } finally {
    await client.close();
  }
  const store = new Store(db);
  assert.equal(store.listRoadRatings()[0]!.rating, 4);
  assert.equal(store.listNotes().length, 0);
  store.close();
});

test("mcp: a closed form stores nothing; a client without forms gets the review to confirm in chat", async () => {
  const db = library();
  const withForms = await connect(db, true);
  withForms.setRequestHandler(ElicitRequestSchema, async () => ({ action: "cancel" }));
  try {
    const closed = textOf(await withForms.callTool({ name: "reviewRide", arguments: { roadbook: "1" } }));
    assert.match(closed, /nothing stored, the notes stay pending/);
  } finally {
    await withForms.close();
  }
  const plain = await connect(db, false);
  try {
    const review = textOf(await plain.callTool({ name: "reviewRide", arguments: { roadbook: "1" } }));
    assert.match(review, /proposed rating 5/);
    assert.doesNotMatch(review, /rider's answers/);
  } finally {
    await plain.close();
  }
  const store = new Store(db);
  assert.equal(store.listRoadRatings().length, 0);
  assert.equal(store.listNotes().length, 1);
  store.close();
});

test("mcp: saved rides and rated roads are published as resources", async () => {
  const db = library();
  const client = await connect(db, false);
  try {
    const listed = await client.listResources();
    const uris = listed.resources.map((r) => r.uri);
    for (const uri of ["ride://library", "ride://roads/rated", "ride://ride/1"]) assert.ok(uris.includes(uri), uri);
    const ride = await client.readResource({ uri: "ride://ride/1" });
    assert.match((ride.contents[0] as { text: string }).text, /Straight north/);
    const rated = await client.readResource({ uri: "ride://roads/rated" });
    assert.equal((rated.contents[0] as { text: string }).text, "Nothing rated yet.");
  } finally {
    await client.close();
  }
});

test("mcp: a large library is attached 20 roadbooks at a time; any one still opens by its number", async () => {
  const db = library();
  const store = new Store(db);
  for (let i = 0; i < 22; i++) copyRoadbook(store, 1, `Copy ${i + 1}`);
  store.close();
  const client = await connect(db, false);
  try {
    const library = ((await client.readResource({ uri: "ride://library" })).contents[0] as { text: string }).text.split(
      "\n",
    );
    assert.equal(library.filter((line) => line.startsWith("#")).length, 20);
    assert.match(library[0]!, /^#23 {2}Copy 22 \(from #1\)/, "newest first");
    assert.equal(library.at(-1), "Page 1 of 2 (23 roadbooks). Next: call listRoadbooks with page 2");
    const offered = (await client.listResources()).resources.filter((r) => r.uri.startsWith("ride://ride/"));
    assert.equal(offered.length, 20);
    assert.match(
      ((await client.readResource({ uri: "ride://ride/1" })).contents[0] as { text: string }).text,
      /Straight north/,
    );
  } finally {
    await client.close();
  }
});

test("mcp: saving a repeat of an earlier ride asks the rider; yes keeps a copy, no keeps nothing", async () => {
  const db = library();
  const loop = { waypoints: ["Lille", "Cassel", "Mont des Cats"], roundTrip: true };
  const planAndSave = async (client: Client) => {
    await client.callTool({ name: "rideSettings", arguments: { home: "Lille" } });
    const routeId = JSON.parse(textOf(await client.callTool({ name: "calculateTrip", arguments: loop }))).routeId;
    return textOf(
      await client.callTool({
        name: "saveRoadbook",
        arguments: { routeId, name: "Flandre", rideDate: null, departure: null, itinerary: "135 km", request: "loop" },
      }),
    );
  };
  // An earlier session saved the loop.
  const earlier = await connect(db, false);
  try {
    assert.match(await planAndSave(earlier), /Saved as roadbook #2/);
  } finally {
    await earlier.close();
  }
  // Today's session plans the same loop: the rider is asked, twice, and answers no then yes.
  const today = await connect(db, true);
  const answers = [false, true];
  const asked: string[] = [];
  today.setRequestHandler(ElicitRequestSchema, async (request) => {
    asked.push((request.params as { message: string }).message);
    return { action: "accept", content: { save: answers.shift() } };
  });
  try {
    assert.match(await planAndSave(today), /chose not to keep a copy/);
    assert.match(
      asked[0]!,
      /same roads as roadbook #2 "Flandre"\. Not saved\. Ride it again instead \("plan a ride from roadbook 2 on Saturday"\)[\s\S]*Save it anyway/,
    );
    assert.match(await planAndSave(today), /Saved as roadbook #3/);
  } finally {
    await today.close();
  }
  // Without forms, the model is told to ask in chat, as before.
  const plain = await connect(db, false);
  try {
    assert.match(await planAndSave(plain), /Not saved: .*Tell the rider/);
  } finally {
    await plain.close();
  }
});

test("mcp: a delete is asked in a dialog; no keeps everything, yes deletes, road ratings stay", async () => {
  const db = library();
  const client = await connect(db, true);
  const answers = [false, true];
  const asked: string[] = [];
  client.setRequestHandler(ElicitRequestSchema, async (request) => {
    asked.push((request.params as { message: string }).message);
    return { action: "accept", content: { delete: answers.shift() } };
  });
  try {
    const remove = async () => textOf(await client.callTool({ name: "deleteRoadbook", arguments: { roadbook: "1" } }));
    assert.equal(await remove(), "Not deleted: the rider said no.");
    assert.match(asked[0]!, /^Delete roadbook #1 "Straight north", its 1 ride and 1 note\?/);
    assert.match(await remove(), /^Deleted roadbook #1 "Straight north"\.$/);
    const list = textOf(await client.callTool({ name: "listRoadbooks", arguments: {} }));
    assert.doesNotMatch(list, /#1 /);
  } finally {
    await client.close();
  }
});

test("mcp: a low roadbook rating asks in a dialog whether the roads or the loop were bad", async () => {
  const db = library();
  const client = await connect(db, true);
  const answers: Array<{ action: string; content?: { roads: boolean } }> = [
    { action: "cancel" },
    { action: "accept", content: { roads: false } },
    { action: "accept", content: { roads: true } },
  ];
  const asked: string[] = [];
  client.setRequestHandler(ElicitRequestSchema, async (request) => {
    asked.push((request.params as { message: string }).message);
    return answers.shift()! as never;
  });
  const rate = async () =>
    textOf(await client.callTool({ name: "rateRide", arguments: { roadbook: "1", rating: 1, note: "dull" } }));
  try {
    assert.equal(await rate(), "Not rated: the rider closed the question.");
    assert.match(asked[0]!, /^What was bad about "Straight north": the roads themselves, or the way the loop/);
    assert.match(await rate(), /^Rated #1 "Straight north" 1\/5 as a loop: its roads stay usable/);
    assert.match(await rate(), /^Rated #1 "Straight north" 1\/5, and its \d+ leg\(s\): their roads are avoided/);
    const scoped = textOf(
      await client.callTool({ name: "rateRide", arguments: { roadbook: "1", rating: 0, scope: "loop" } }),
    );
    assert.match(scoped, /as a loop/, "a scope given up front asks nothing");
    assert.equal(asked.length, 3);
  } finally {
    await client.close();
  }
});

test("mcp: plain words get the full guidance, in any client", async () => {
  const client = await connect(library(), false);
  try {
    const instructions = client.getInstructions() ?? "";
    assert.match(instructions, /Plain words are enough, slash commands are only shortcuts/);
    assert.match(instructions, /before planning any new ride asked in plain words, in any client, call planningGuide/);
    const guide = textOf(
      await client.callTool({ name: "planningGuide", arguments: { request: "plan me a ride this Saturday" } }),
    );
    assert.match(guide, /^You plan one-day motorcycle rides/);
    assert.match(guide, /Rider's request: plan me a ride this Saturday/);
    const edit = textOf(
      await client.callTool({ name: "planningGuide", arguments: { request: "50 km longer", roadbook: "1" } }),
    );
    assert.match(edit, /This concerns roadbook #1 "Straight north"/);
  } finally {
    await client.close();
  }
});

test("mcp: with API scouts off, the client is told to scout with parallel subagents; with them on, nothing changes", async () => {
  const off = await connect(library(), false);
  try {
    assert.match(off.getInstructions() ?? "", /scout 2-4 areas with parallel subagents as planningGuide explains/);
    const guide = textOf(await off.callTool({ name: "planningGuide", arguments: { request: "a twisty loop" } }));
    assert.match(guide, /start one subagent per area in the same turn/);
    assert.match(guide, /Scout brief:\nYou scout one area for a one-day motorcycle loop/);
    assert.match(guide, /call reportScout once with your area/);
    assert.ok(guide.indexOf("Scout brief:") < guide.indexOf("Rider's request: a twisty loop"), "with the rules");
    const edit = textOf(
      await off.callTool({ name: "planningGuide", arguments: { request: "50 km longer", roadbook: "1" } }),
    );
    assert.doesNotMatch(edit, /subagent/, "an edit is not scouted");
  } finally {
    await off.close();
  }
  // A placeholder key: nothing is called at connection, so it never reaches the API.
  const on = await connect(library(), false, { RIDE_SCOUTS: "1", ANTHROPIC_API_KEY: "test-placeholder" });
  try {
    assert.match(on.getInstructions() ?? "", /then scoutAreas with 2-4 areas/);
    assert.doesNotMatch(on.getInstructions() ?? "", /subagent/);
    const guide = textOf(await on.callTool({ name: "planningGuide", arguments: { request: "a twisty loop" } }));
    assert.doesNotMatch(guide, /subagent/);
  } finally {
    await on.close();
  }
});

test("mcp: a roadbook is named as such: tools say roadbook and take `roadbook`, only a recorded ride is `ride`", async () => {
  const client = await connect(library(), false);
  try {
    const tools = (await client.listTools()).tools;
    const names = tools.map((t) => t.name);
    for (const old of ["saveRide", "showRide", "refreshRide", "showRideMap", "keepRideVersion", "listSavedRides"]) {
      assert.ok(!names.includes(old), `${old} is gone`);
    }
    const withRide = tools.filter((t) => "ride" in (t.inputSchema.properties ?? {})).map((t) => t.name);
    assert.deepEqual(withRide, ["getRecordedRide", "exportRecordedRideGpx", "reviewRecordedRide"]);
    const prompts = (await client.listPrompts()).prompts;
    for (const p of prompts) {
      assert.ok(!p.arguments?.some((a) => a.name === "ride"), `${p.name} takes roadbook, not ride`);
    }
    assert.deepEqual(
      ["save-roadbook", "show-roadbook", "edit-roadbook"].filter((n) => !prompts.some((p) => p.name === n)),
      [],
    );
  } finally {
    await client.close();
  }
});

test("mcp: every tool declares all four hints, as the server means them", async () => {
  const client = await connect(library(), false);
  try {
    const tools = (await client.listTools()).tools;
    for (const tool of tools) {
      for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
        assert.equal(typeof tool.annotations?.[hint], "boolean", `${tool.name} ${hint}`);
      }
    }
    const hints = Object.fromEntries(tools.map((t) => [t.name, t.annotations!]));
    assert.equal(hints.calculateTrip!.readOnlyHint, true);
    assert.equal(hints.listSavedRoadbooks!.openWorldHint, false, "the library is local");
    assert.equal(hints.saveRoadbook!.readOnlyHint, false);
    assert.equal(hints.saveRoadbook!.idempotentHint, false, "saving twice stores twice");
    assert.equal(hints.exportGpx!.destructiveHint, true, "may overwrite a file");
    assert.equal(hints.showRoadbook!.openWorldHint, false);
  } finally {
    await client.close();
  }
});

test("mcp: every tool answers when called by name through a client", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ride-tools-"));
  const gpx = join(dir, "shared.gpx");
  writeFileSync(
    gpx,
    `<gpx><trk><name>Club ride</name><trkseg>${Array.from({ length: 30 }, (_, i) => `<trkpt lat="${50.63 + i * 0.004}" lon="${3.05 - i * 0.012}"/>`).join("")}</trkseg></trk></gpx>`,
  );
  const db = library();
  const client = await connect(db, false);
  const called = new Set<string>();
  const call = async (name: string, args: Record<string, unknown>) => {
    called.add(name);
    const result = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    assert.ok(!result.isError, `${name} failed: ${result.content[0]?.text}`);
    return result.content[0]!.text;
  };
  const loop = { waypoints: ["Lille", "Cassel", "Mont des Cats"], roundTrip: true };
  try {
    await call("rideSettings", { home: "Lille" });
    await call("listSavedRoadbooks", {});
    assert.match(await call("listRecordedRides", {}), /No recorded ride/);
    assert.match(await call("reviewRecordedRide", {}), /No recorded ride/);
    const store = new Store(db);
    keepRide(
      store,
      "free",
      '<gpx><trk><trkseg><trkpt lat="50.4" lon="3"><time>2026-10-31T09:00:00Z</time></trkpt><trkpt lat="50.5" lon="3"><time>2026-10-31T09:00:01Z</time></trkpt></trkseg></trk></gpx>',
    );
    store.close();
    assert.equal(JSON.parse(await call("getRecordedRide", {})).ride.id, "free");
    assert.equal(JSON.parse(await call("exportRecordedRideGpx", { ride: "free" })).rideId, "free");
    assert.match(await call("recallArea", { location: "Lille", query: "Flandre" }), /"radiusKm":40/);
    await call("getWeather", { location: "Lille", date: "2026-10-10" });
    await call("searchRoads", { location: "Cassel" });
    const routeId = JSON.parse(await call("calculateTrip", loop)).routeId;
    await call("importRoute", { file: gpx });
    await call("getTraffic", { waypoints: loop.waypoints, departAt: "2026-10-10T09:00:00" });
    await call("getDaylight", { location: "Lille", date: "2026-10-10" });
    await call("getSpeedCameras", { routeId });
    await call("findStops", { routeId });
    // Any day from tomorrow: a departure already past is refused.
    const ahead = new Intl.DateTimeFormat("en-CA").format(Date.now() + 2 * 86_400_000);
    await call("planStops", { routeId, departure: "9:00", date: ahead });
    const past = await client.callTool({
      name: "planStops",
      arguments: { routeId, departure: "09:00", date: "2026-10-01" },
    });
    assert.ok(past.isError);
    assert.match(textOf(past), /Departure 2026-10-01 09:00 is already past \(now /);
    await call("checkConditions", { routeId, date: "2026-10-10", departure: "09:00" });
    assert.match(
      await call("scoutAreas", {
        areas: [{ name: "Flandre", location: "Cassel" }],
        rideDate: ahead,
        departure: "09:00",
        maxDistanceKm: 200,
        maxRidingMinutes: null,
        constraints: "dry",
        start: "50.3397,4.2869",
      }),
      /API scouts are off here \(disabled by RIDE_SCOUTS=0\)[\s\S]*"brief":"Area to scout: Flandre \(around Cassel\)\.\\nStart and end point of the loop: 50\.3397,4\.2869/,
    );
    // A subagent's verdict, with the loop it routed: figures from the loop, remembered for later sessions.
    assert.match(
      await call("reportScout", {
        area: "Flandre",
        location: "Cassel",
        found: false,
        routeId,
        verdict: "too many villages on the way",
      }),
      /^Remembered: Flandre, nothing good found, 135 km, [\d.]+% open road, [\d.]+% in 50 zones\. too many villages/,
    );
    const recalled = JSON.parse(await call("recallArea", { location: "Cassel", radiusKm: 40 })) as {
      scoutedAreas: Array<{
        area: string;
        found: boolean;
        distanceKm: number;
        verdict: string;
        scoutedDaysAgo: number;
      }>;
    };
    assert.deepEqual(
      recalled.scoutedAreas.map((a) => [a.area, a.found, a.distanceKm, a.verdict, a.scoutedDaysAgo]),
      [["Flandre", false, 135, "too many villages on the way", 0]],
    );
    assert.match(
      await call("reportScout", { area: "Hills", location: "Cassel", found: false, verdict: "all gravel" }),
      /^Remembered: Hills, nothing good found\. all gravel/,
      "without a loop, placed at the area's town",
    );
    const unknown = await client.callTool({
      name: "reportScout",
      arguments: { area: "X", location: "Cassel", found: true, routeId: "r99", verdict: "made up" },
    });
    assert.ok(unknown.isError, "a routeId must come from calculateTrip");
    await call("checkItinerary", { routeId, request: "under 200 km", itinerary: "Loop, 135 km." });
    assert.match(
      await call("saveRoadbook", {
        routeId,
        name: "Flandre",
        rideDate: ahead,
        departure: "09:00",
        itinerary: "135 km",
        request: "loop",
      }),
      /Saved as roadbook #2/,
    );
    // Saving again changes roadbook 2 in place; restoring brings version 1 back as version 3.
    assert.match(
      await call("saveRoadbook", {
        routeId,
        name: "Flandre",
        rideDate: null,
        departure: null,
        itinerary: "135 km, v2",
        request: "tweak",
      }),
      new RegExp(
        `^Roadbook #2 changed in place, now version 2; the previous version is kept .*Planned rides now following the new route \\(refresh before riding\\): ${ahead}\\..*keepRoadbookVersion`,
      ),
    );
    assert.match(
      await call("restoreRoadbook", { roadbook: "2", version: 1 }),
      /^Roadbook #2 is back to version 1, saved as version 3/,
    );
    assert.match(
      await call("keepRoadbookVersion", { roadbook: "2", date: ahead }),
      new RegExp(`^The ride of ${ahead} keeps roadbook #2 as it was \\(version 2\\)\\.`),
    );
    assert.match(
      await call("showRoadbook", { roadbook: "2", date: ahead }),
      /135 km, v2/,
      "that ride, with its version",
    );
    assert.match(
      await call("copyRoadbook", { roadbook: "2", name: "Flandre bis" }),
      /^Copied roadbook #2 as #3 "Flandre bis"/,
    );
    await call("exportGpx", { roadbookId: 2, file: join(dir, "ride.gpx") });
    await call("exportMarkdown", { roadbook: "2", file: join(dir, "ride.md") });
    await call("refreshRoadbook", { roadbook: "2", stopsOnly: true });
    await call("rideBriefing", { roadbook: "2" });
    await call("showRoadbook", { roadbook: "2" });
    await call("rateRide", { roadbook: "2", rating: 4, note: "nice" });
    // A stretch rated outside any roadbook: listed with its id, removed after the rider confirms.
    const stretch = await call("rateStretch", { from: "Lille", to: "Cassel", rating: 5, note: "great bends" });
    assert.match(
      stretch,
      /^Rated 5\/5 \(#(\d+)\): .*, "great bends"\. These roads are now sought out by later plans; no roadbook was added\.\nRoads: .*\nCheck it is the road you rode: https:\/\/www\.google\.com\/maps\/dir\//,
    );
    const stretchId = Number(/\(#(\d+)\)/.exec(stretch)![1]);
    assert.match(await call("listRatedRoads", {}), new RegExp(`stretch #${stretchId} .*: 5/5, "great bends"`));
    assert.match(
      await call("deleteStretchRating", { id: stretchId }),
      /^Remove the rating 5\/5 of .*\?\nNothing deleted yet/,
    );
    assert.match(
      await call("deleteStretchRating", { id: stretchId, confirm: true }),
      new RegExp(`^Removed stretch rating #${stretchId}\\.`),
    );
    assert.match(
      await call("rateRide", { roadbook: "2", rating: 2, day: ahead, note: "cold" }),
      new RegExp(`^Rated the ride of ${ahead} on roadbook #2 2/5; the roads keep their own rating\\.`),
    );
    assert.match(
      await call("rideBriefing", { roadbook: "2", date: ahead }),
      new RegExp(`^Briefing for the ride of ${ahead} from roadbook #2 `),
    );
    called.add("showRoadbookMap");
    const map = (await client.callTool({ name: "showRoadbookMap", arguments: { roadbook: "2" } })) as {
      isError?: boolean;
      content: Array<{ type: string; mimeType?: string; data?: string }>;
    };
    assert.ok(!map.isError);
    assert.equal(map.content[0]!.type, "image");
    assert.equal(map.content[0]!.mimeType, "image/png");
    assert.ok(Buffer.from(map.content[0]!.data!, "base64").subarray(1, 4).toString() === "PNG");
    await call("addRideNote", { text: "nice bends", roadbook: "2" });
    await call("reviewRide", { roadbook: "1" });
    assert.match(await call("listRides", {}), /#\d+ {2}.*\| {2}(planned|ridden)[\s\S]*Page 1 of 1 \(\d+ rides?\)\.$/);
    assert.match(await call("listRoadbooks", { page: 1 }), /^#3 {2}[\s\S]*Page 1 of 1 \(3 roadbooks\)\.$/);
    assert.match(
      await call("listRoadbooks", { page: 3 }),
      /Page 3 does not exist: the last is page 1 \(3 roadbooks\)\./,
    );
    assert.match(
      await call("planRide", { roadbook: "1", date: "tomorrow", departure: "9:30" }),
      /^Ride planned from roadbook #1 .* leaving at 09:30\. The roadbook is unchanged\./,
    );
    assert.match(await call("listRoadbooks", {}), /^#3 [\s\S]*#1 .*2 rides/m, "a ride added, no copy");
    assert.match(
      await call("cancelRide", { roadbook: "1", date: "tomorrow" }),
      /^Cancelled the ride of .* stays in the list/,
    );
    assert.match(
      await call("deleteRide", { roadbook: "1", date: "tomorrow" }),
      /^Delete the ride of .* \(cancelled\) from roadbook #1 .*\nNothing deleted yet\. Ask the rider/,
      "without a dialog: the question first, nothing deleted",
    );
    assert.match(await call("deleteRide", { roadbook: "1", date: "tomorrow", confirm: true }), /^Deleted the ride of /);
    assert.match(await call("deleteRoadbook", { roadbook: "2" }), /^Delete roadbook #2 .*\?[\s\S]*Nothing deleted yet/);
    assert.match(await call("deleteRoadbook", { roadbook: "2", confirm: true }), /^Deleted roadbook #2 /);
    await call("planningGuide", { request: "plan me a ride" });
    assert.match(
      await call("capabilities", {}),
      /^Everything agentMotoride does\.[\s\S]*AFTER THE RIDE[\s\S]*rate-stretch/,
    );

    // A new tool must come with its line above.
    const listed = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual([...called].sort(), listed);
  } finally {
    await client.close();
  }
});

test("mcp: rating a ride or a leg is stored and counts at once in the next routed trip", async () => {
  const db = library();
  const client = await connect(db, false);
  const loop = { waypoints: ["Lille", "Cassel", "Mont des Cats"], roundTrip: true };
  try {
    await client.callTool({ name: "rideSettings", arguments: { home: "Lille" } });
    const routeId = JSON.parse(textOf(await client.callTool({ name: "calculateTrip", arguments: loop }))).routeId;
    await client.callTool({
      name: "saveRoadbook",
      arguments: { routeId, name: "Flandre", rideDate: null, departure: null, itinerary: "135 km", request: "loop" },
    });
    assert.match(
      textOf(await client.callTool({ name: "rateRide", arguments: { roadbook: "2", rating: 0, note: "never again" } })),
      /^Not rated yet\. What was bad about "Flandre": the roads themselves, or the way the loop was put together/,
      "a low roadbook rating asks what was bad",
    );
    assert.match(
      textOf(
        await client.callTool({
          name: "rateRide",
          arguments: { roadbook: "2", rating: 0, note: "never again", scope: "roads" },
        }),
      ),
      /^Rated #2 "Flandre" 0\/5, and its 3 leg\(s\): their roads are avoided by later plans\./,
    );
    // The same session routes the same roads again: they now count as rated never again.
    const again = JSON.parse(textOf(await client.callTool({ name: "calculateTrip", arguments: loop })));
    assert.match(again.ratedRoads.verdict, /^AVOID/);
    assert.match(
      textOf(await client.callTool({ name: "rateRide", arguments: { roadbook: "Flandre", leg: 2, rating: 5 } })),
      /Rated leg 2 \(.+\) of #2 "Flandre" 5\/5/,
    );
    const bad = (await client.callTool({ name: "rateRide", arguments: { roadbook: "2", leg: 9, rating: 3 } })) as {
      isError?: boolean;
    };
    assert.equal(bad.isError, true);
  } finally {
    await client.close();
  }
  const store = new Store(db);
  const ride = store.findRide("2")!;
  assert.equal(ride.rating, 0);
  assert.equal(ride.notes, "never again");
  assert.equal(ride.legs[1]!.rating, 5);
  store.close();
});
