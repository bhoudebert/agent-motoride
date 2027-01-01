import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateLean, type LeanPoint } from "../src/leanEstimate.ts";

const point = (x: number, y: number, i: number): LeanPoint => ({
  lat: y / 111195,
  lon: x / 111195,
  time: i * 1000,
  speedMps: 20,
  accuracyM: 3,
});
const straight = Array.from({ length: 9 }, (_, i) => point(0, i * 20, i));

test("straight GPS path cannot support a large gyro lean; gaps and poor accuracy are unknown", () => {
  assert.deepEqual(estimateLean(straight, 4), { degrees: 0, quality: "gps-supported" });
  assert.equal(estimateLean(straight, 0).degrees, null);
  const poor = straight.map((p, i) => (i === 4 ? { ...p, accuracyM: 40 } : p));
  assert.equal(estimateLean(poor, 4).degrees, null);
  const gap = straight.map((p, i) => (i >= 5 ? { ...p, time: p.time + 5000 } : p));
  assert.equal(estimateLean(gap, 4).degrees, null);
  assert.equal(
    estimateLean(
      straight.map((p) => ({ ...p, speedMps: null })),
      4,
    ).degrees,
    null,
  );
  assert.equal(
    estimateLean(
      straight.map((p) => ({ ...p, speedMps: 4 })),
      4,
    ).quality,
    "low-speed",
  );
});

test("signed steady arcs give physically appropriate equilibrium lean", () => {
  for (const sign of [-1, 1]) {
    const arc = Array.from({ length: 9 }, (_, i) =>
      point(sign * 100 * (Math.cos(i * 0.2) - 1), 100 * Math.sin(i * 0.2), i),
    );
    const r = estimateLean(arc, 4);
    assert.equal(r.quality, "gps-supported");
    assert.ok(Math.abs(r.degrees! - (sign * Math.atan(4 / 9.81) * 180) / Math.PI) < 0.1);
  }
});
