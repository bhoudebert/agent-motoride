import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepRide } from "../src/recordedRides.ts";
import { recordedGpxChunk, recordedRideDetails } from "../src/recordedTelemetry.ts";
import { Store } from "../src/store.ts";

const point = (second: number, ext = "", altitude = "") =>
  `<trkpt lat="50.45" lon="3.${200000 + second * 100}">${altitude}<time>2026-10-31T09:00:0${second}.000Z</time><extensions>${ext}</extensions></trkpt>`;
const gpx = `<gpx xmlns:motoride="https://example.org/m"><metadata><name>Free ride 🏍️</name><extensions><motoride:ride name="Free ride" peakLeftDeg="29" peakRightDeg="35"/></extensions></metadata><trk><trkseg>${point(2, "<motoride:lean>-34.7</motoride:lean><motoride:speed>20</motoride:speed><motoride:brakeg>-0.48</motoride:brakeg><motoride:latg>-0.7</motoride:latg><motoride:turn>-0.28</motoride:turn>", "<ele>80</ele>")}${point(0, "<motoride:lean>28.5</motoride:lean><motoride:speed>15</motoride:speed><motoride:brakeg>0.6</motoride:brakeg><motoride:latg>0.55</motoride:latg><motoride:turn>0.32</motoride:turn>", "<ele>45</ele>")}${point(1, "<motoride:lean>0</motoride:lean><motoride:speed> </motoride:speed><motoride:latg>NaN</motoride:latg><motoride:unknown>preserve me</motoride:unknown>")}</trkseg></trk></gpx>`;

test("free ride telemetry preserves signed readings, missing readings, chronological indices and full-track peaks", () => {
  const store = new Store(":memory:");
  try {
    keepRide(store, "free-1", gpx);
    const summary = recordedRideDetails(store);
    assert.equal(summary.ride.roadbook, null);
    assert.equal(summary.ride.peakLeftDeg, 29);
    assert.equal(summary.durationSeconds, 2);
    assert.equal(summary.sampleCount, 3);
    assert.deepEqual(summary.coverage, {
      speedMps: 2,
      altitudeM: 2,
      leanDeg: 3,
      lateralG: 2,
      brakingG: 2,
      turnRateRadS: 2,
    });
    assert.equal(summary.summary.maxRecordedSpeedKmh, 72);
    assert.equal(summary.summary.peakLeft?.value, 28.5);
    assert.equal(summary.summary.peakLeft?.index, 0);
    assert.equal(summary.summary.peakRight?.value, 34.7);
    assert.equal(summary.summary.peakRight?.sample.leanDeg, -34.7);
    assert.equal(summary.summary.peakRight?.index, 2);
    assert.equal(summary.summary.peakRight?.sample.time, "2026-10-31T09:00:02.000Z");
    assert.equal(summary.summary.peakBraking?.value, 0.6);
    assert.equal(summary.summary.peakAcceleration?.value, 0.48);
    assert.equal(summary.summary.peakLateral?.sample.lateralG, -0.7);
    assert.equal(summary.summary.peakTurnRate?.value, 0.32);
    assert.equal(summary.summary.minAltitudeM, 45);
    assert.equal(summary.summary.maxAltitudeM, 80);
    assert.deepEqual(summary.samples, []);
    assert.equal(summary.nextOffset, null);

    const page = recordedRideDetails(store, "free-1", 1, 1);
    assert.deepEqual(page.summary, summary.summary);
    assert.equal(page.nextOffset, 2);
    assert.equal(page.samples[0]?.speedMps, null);
    assert.equal(page.samples[0]?.leanDeg, 0);
    assert.equal(page.samples[0]?.lateralG, null);
    assert.equal(recordedRideDetails(store, "Free ride", 2, 1).nextOffset, null);
    assert.throws(() => recordedRideDetails(store, "free-1", 4, 1), /offset exceeds/);
  } finally {
    store.close();
  }
});

test("old recordings have no invented motion or speed data; ambiguous and missing selectors fail", () => {
  const store = new Store(":memory:");
  try {
    assert.throws(() => recordedRideDetails(store), /No recorded ride/);
    const plain = `<gpx><trk><trkseg>${point(0)}${point(1)}</trkseg></trk></gpx>`;
    keepRide(store, "old-a", plain);
    keepRide(store, "old-b", plain);
    const old = recordedRideDetails(store, "old-a", 0, 2);
    assert.equal(old.summary.peakLeft, null);
    assert.equal(old.summary.peakBraking, null);
    assert.equal(old.summary.maxRecordedSpeedKmh, null);
    assert.equal(old.coverage.leanDeg, 0);
    assert.equal(old.samples[0]?.turnRateRadS, null);
    assert.throws(() => recordedRideDetails(store, "old"), /2 recorded rides match/);
    assert.throws(() => recordedRideDetails(store, "unknown"), /No recorded ride matches/);
  } finally {
    store.close();
  }
});

test("the chunked GPX is lossless, including Unicode, header and unknown extensions, and identifies replacements", () => {
  const store = new Store(":memory:");
  try {
    keepRide(store, "free-1", gpx);
    const split = gpx.indexOf("🏍");
    const first = recordedGpxChunk(store, undefined, 0, split + 1);
    assert.equal(first.nextOffset, split, "do not split a surrogate pair");
    assert.throws(() => recordedGpxChunk(store, "free-1", split + 1), /splits a Unicode character/);
    let joined = first.gpx;
    let offset: number | null = first.nextOffset;
    while (offset !== null) {
      const chunk = recordedGpxChunk(store, first.rideId, offset, 90);
      assert.equal(chunk.sha256, first.sha256);
      assert.equal(chunk.totalChars, gpx.length);
      joined += chunk.gpx;
      offset = chunk.nextOffset;
    }
    assert.equal(joined, gpx);
    assert.equal(first.filename, "free-1.gpx");
    assert.throws(() => recordedGpxChunk(store, "free-1", gpx.length + 1), /offset exceeds/);
    keepRide(store, "free-1", gpx.replace("preserve me", "updated"));
    assert.notEqual(recordedGpxChunk(store).sha256, first.sha256);
  } finally {
    store.close();
  }
});

test("terminal summary and GPX export read the same uploaded ride", () => {
  const dir = mkdtempSync(join(tmpdir(), "recorded-telemetry-"));
  const db = join(dir, "rides.db");
  try {
    const store = new Store(db);
    keepRide(store, "free-1", gpx);
    store.close();
    const run = (command: string) =>
      execFileSync(process.execPath, ["src/rides.ts", command, "free-1"], {
        env: { PATH: process.env.PATH ?? "", RIDE_DB: db, RIDE_SCOUTS: "0" },
        encoding: "utf8",
      });
    assert.equal(JSON.parse(run("show-recorded")).summary.peakRight.value, 34.7);
    assert.equal(run("export-recorded"), gpx);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GPS reanalysis exposes a gyro spike separately while preserving the original GPX", () => {
  const store = new Store(":memory:");
  try {
    const track = Array.from(
      { length: 9 },
      (_, i) =>
        `<trkpt lat="${50 + (i * 20) / 111195}" lon="3"><time>${new Date(Date.UTC(2026, 9, 31, 9, 0, i)).toISOString()}</time><extensions><motoride:speed>20</motoride:speed><motoride:lean>${i === 4 ? -53.9 : 0}</motoride:lean></extensions></trkpt>`,
    ).join("");
    const original = `<gpx><trk><trkseg>${track}</trkseg></trk></gpx>`;
    keepRide(store, "spike", original);
    const all = recordedRideDetails(store, "spike", 4, 1);
    assert.equal(all.summary.peakRight?.value, 53.9);
    assert.equal(all.leanReanalysis.peakRight, null);
    assert.equal(all.leanReanalysis.disagreementCount, 1);
    assert.equal(all.samples[0]?.gpsLeanDeg, 0);
    assert.equal(all.samples[0]?.recordedLeanDisagrees, true);
    assert.equal(all.samples[0]?.leanDeg, -53.9);
    assert.equal(recordedGpxChunk(store, "spike").gpx, original);
  } finally {
    store.close();
  }
});
