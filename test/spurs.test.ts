import assert from "node:assert/strict";
import { test } from "node:test";
import { encodePolyline } from "../src/geometry.ts";
import { MIN_SPUR_KM, retraceAtWaypoint } from "../src/spurs.ts";
import { computeTrip } from "../src/tools/trip.ts";
import { haversineKm } from "../src/tools/geo.ts";

// 1 degree of longitude at 50.5 N is about 70.7 km: 0.001 degree is about 70 m.
const at = (lat: number, lon: number) => ({ lat, lon });
const road = (from: number, to: number, lat = 50.5, steps = 40) =>
  Array.from({ length: steps + 1 }, (_, i) => at(lat, from + ((to - from) * i) / steps));

test("a leg that comes back along the road it went in on is a spur, and its junction is where it starts", () => {
  // Along the road to lon 3.01, in along a side road (lat 50.5 -> 50.51) to its end, and back.
  const side = Array.from({ length: 21 }, (_, i) => at(50.5 + (0.01 * i) / 20, 3.01));
  const before = [...road(3.0, 3.01), ...side.slice(1)];
  const after = [...side].reverse().concat(road(3.01, 3.02).slice(1));
  const found = retraceAtWaypoint(before, after);
  assert.ok(found, "the retrace is found");
  assert.ok(Math.abs(found.km - 1.11) < 0.05, `about 1.1 km, got ${found.km}`);
  assert.ok(haversineKm(found.junction, at(50.5, 3.01)) < 0.03, "the junction is where the side road leaves the road");
});

test("a route that goes on past the waypoint to a turning loop and comes back along the same road is a spur too", () => {
  // The branch road leaves the road at lon 3.01 and runs north to a village; the waypoint is on it, the loop is 0.3 km further.
  const branch = (from: number, to: number) =>
    Array.from({ length: 21 }, (_, i) => at(50.5 + from + ((to - from) * i) / 20, 3.01));
  const toWaypoint = [...road(3.0, 3.01), ...branch(0, 0.006).slice(1)];
  // On past the waypoint to the end of the branch (about 0.33 km), round a small loop, and back down the same road.
  const out = branch(0.006, 0.009);
  const back = [...branch(0.009, 0.006), ...branch(0.006, 0).slice(1), ...road(3.01, 3.02).slice(1)];
  const found = retraceAtWaypoint(toWaypoint, [...out, ...back.slice(1)]);
  assert.ok(found, "the detour is found although the way back starts past the waypoint");
  assert.ok(haversineKm(found.junction, at(50.5, 3.01)) < 0.05, "the junction is where the branch leaves the road");
  assert.ok(found.km > 0.6, `the detour reaches about 0.67 km up the branch, got ${found.km}`);
});

test("a route that goes on past the waypoint, or leaves by another road, is not a spur", () => {
  assert.equal(retraceAtWaypoint(road(3.0, 3.01), road(3.01, 3.02)), null);
  const turn = Array.from({ length: 21 }, (_, i) => at(50.5 + (0.01 * i) / 20, 3.01));
  assert.equal(retraceAtWaypoint(road(3.0, 3.01), turn), null, "a right-angle turn is a turn");
});

test("a few metres of back and forth is the geocoder's offset from the road, not a spur", () => {
  const before = [...road(3.0, 3.01), at(50.50005, 3.01)];
  const after = [at(50.50005, 3.01), ...road(3.01, 3.02)];
  assert.equal(retraceAtWaypoint(before, after), null);
  assert.ok(MIN_SPUR_KM >= 0.05);
});

test("calculateTrip moves a waypoint that sits down a dead-end street to the junction and routes again", async () => {
  const side = Array.from({ length: 21 }, (_, i) => at(50.5 + (0.01 * i) / 20, 3.01));
  const spurLegs = [
    { shape: encodePolyline([...road(3.0, 3.01), ...side.slice(1)]) },
    { shape: encodePolyline([...[...side].reverse(), ...road(3.01, 3.02).slice(1)]) },
  ];
  const cleanLegs = [{ shape: encodePolyline(road(3.0, 3.01)) }, { shape: encodePolyline(road(3.01, 3.02)) }];
  const asked: Array<Array<{ lat: number; lon: number }>> = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.pathname !== "/route") throw new Error(`unexpected ${url.host}${url.pathname}`); // the speed-limit profile then fails: not needed here
    const locations = JSON.parse(String(init.body)).locations;
    asked.push(locations);
    const legs = (asked.length === 1 ? spurLegs : cleanLegs).map((l) => ({
      shape: l.shape,
      summary: { length: 1.5, time: 120, has_highway: false, has_toll: false },
    }));
    return new Response(JSON.stringify({ trip: { summary: { length: 3, time: 240 }, legs } }), { status: 200 });
  }) as typeof fetch;
  try {
    const trip = await computeTrip({ waypoints: ["50.5,3.0", "50.51,3.01", "50.5,3.02"] });
    assert.equal(asked.length, 2, "routed again once with the waypoint moved");
    assert.deepEqual(asked[0]![1], { lat: 50.51, lon: 3.01 }, "first as given");
    assert.ok(haversineKm(asked[1]![1]!, at(50.5, 3.01)) < 0.03, "then at the junction");
    assert.equal(trip.result.adjustedWaypoints.length, 1);
    assert.equal(trip.result.adjustedWaypoints[0]!.index, 1);
    assert.ok(trip.result.adjustedWaypoints[0]!.spurKm > 1);
    assert.ok(
      haversineKm(at(...(trip.result.legs[0]!.toCoords.split(",").map(Number) as [number, number])), at(50.5, 3.01)) <
        0.03,
    );

    asked.length = 0;
    const exact = await computeTrip({ waypoints: ["50.5,3.0", "50.51,3.01", "50.5,3.02"], exactWaypoints: true });
    assert.equal(asked.length, 1, "exactWaypoints keeps the waypoint where it is");
    assert.deepEqual(exact.result.adjustedWaypoints, []);
  } finally {
    globalThis.fetch = real;
  }
});

test("a detour longer than 3 km is left where it is and reported, in case it is a place the rider means to go to", async () => {
  // A side road of about 4.4 km (0.04 degree of latitude) to its end and back.
  const side = Array.from({ length: 41 }, (_, i) => at(50.5 + (0.04 * i) / 40, 3.01));
  const legs = [
    { shape: encodePolyline([...road(3.0, 3.01), ...side.slice(1)]) },
    { shape: encodePolyline([...[...side].reverse(), ...road(3.01, 3.02).slice(1)]) },
  ].map((l) => ({ shape: l.shape, summary: { length: 5, time: 300, has_highway: false, has_toll: false } }));
  let asked = 0;
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    if (new URL(String(input instanceof Request ? input.url : input)).pathname !== "/route")
      throw new Error("unexpected");
    asked++;
    return new Response(JSON.stringify({ trip: { summary: { length: 10, time: 600 }, legs } }), { status: 200 });
  }) as typeof fetch;
  try {
    const trip = await computeTrip({ waypoints: ["50.5,3.0", "50.54,3.01", "50.5,3.02"] });
    assert.equal(asked, 1, "not routed again");
    assert.deepEqual(trip.result.adjustedWaypoints, []);
    assert.equal(trip.result.longDetours.length, 1);
    assert.equal(trip.result.longDetours[0]!.index, 1);
    assert.ok(trip.result.longDetours[0]!.spurKm > 3);
  } finally {
    globalThis.fetch = real;
  }
});
