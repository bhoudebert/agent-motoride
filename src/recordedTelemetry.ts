import { estimateLean, LEAN_METHOD } from "./leanEstimate.ts";
import { createHash } from "node:crypto";
import { pickRecordedRide } from "./recordedReview.ts";
import { rideGpx } from "./recordedRides.ts";
import type { Store } from "./store.ts";

/** The same GPX extensions as MobileMotoRide's recording.ts and review.ts. No inferred sensor values. */
export interface RecordedSample {
  lat: number;
  lon: number;
  time: string;
  speedMps: number | null;
  altitudeM: number | null;
  leanDeg: number | null;
  lateralG: number | null;
  brakingG: number | null;
  turnRateRadS: number | null;
  accuracyM: number | null;
  gyroLeanDeg: number | null;
  leanMethod: string | null;
}

const number = (text: string | undefined): number | null => {
  const value = text?.trim() ? Number(text) : NaN;
  return Number.isFinite(value) ? value : null;
};

/** Like the library's track parser, retain time-stamped positions in chronological order. */
export function recordedSamples(gpx: string): RecordedSample[] {
  const points: RecordedSample[] = [];
  for (const [, attrs = "", body = ""] of gpx.matchAll(/<trkpt\b([^>]*)>([\s\S]*?)<\/trkpt>/g)) {
    const lat = number(/\blat="([^"]+)"/.exec(attrs)?.[1]);
    const lon = number(/\blon="([^"]+)"/.exec(attrs)?.[1]);
    const time = Date.parse(/<time>([^<]+)<\/time>/.exec(body)?.[1] ?? "");
    if (lat === null || lon === null || !Number.isFinite(time)) continue;
    const tag = (name: string) => number(new RegExp(`<${name}>([^<]*)</${name}>`).exec(body)?.[1]);
    points.push({
      lat,
      lon,
      time: new Date(time).toISOString(),
      speedMps: tag("motoride:speed"),
      altitudeM: tag("ele"),
      leanDeg: tag("motoride:lean"),
      lateralG: tag("motoride:latg"),
      brakingG: tag("motoride:brakeg"),
      turnRateRadS: tag("motoride:turn"),
      accuracyM: tag("motoride:accuracy"),
      gyroLeanDeg: tag("motoride:gyroLean"),
      leanMethod: /<motoride:leanMethod>([^<]+)<\/motoride:leanMethod>/.exec(body)?.[1] ?? null,
    });
  }
  return points.sort((a, b) => a.time.localeCompare(b.time));
}

export function readRecordedRide(store: Store, which?: string) {
  const ride = pickRecordedRide(store, which);
  const gpx = rideGpx(store, ride.id);
  if (gpx === undefined) throw new Error(`No recorded GPX for "${ride.id}".`);
  return { ride, gpx, sha256: createHash("sha256").update(gpx).digest("hex") };
}

type Reading = "speedMps" | "altitudeM" | "leanDeg" | "lateralG" | "brakingG" | "turnRateRadS";
interface Peak {
  value: number;
  index: number;
  sample: RecordedSample;
}

/** All extrema and counts refer to the full ride, even when only a page of samples is requested. */
export function recordedRideDetails(store: Store, which?: string, offset = 0, limit = 0) {
  const { ride, gpx, sha256 } = readRecordedRide(store, which);
  const points = recordedSamples(gpx);
  if (offset > points.length) throw new Error(`Sample offset exceeds the ${points.length} recorded points.`);
  const count = (key: Reading) => points.reduce((n, p) => n + (p[key] === null ? 0 : 1), 0);
  const peak = (key: Reading, transform: (v: number) => number, positiveOnly = false): Peak | null => {
    let best: Peak | null = null;
    points.forEach((sample, index) => {
      const reading = sample[key];
      if (reading === null) return;
      const value = transform(reading);
      if ((!positiveOnly || value > 0) && (!best || value > best.value)) best = { value, index, sample };
    });
    return best;
  };
  const identity = (v: number) => v;
  const negate = (v: number) => -v;
  const speed = peak("speedMps", identity);
  const end = Math.min(points.length, offset + limit);
  const fixes = points.map((p) => ({ ...p, time: Date.parse(p.time) }));
  const estimates = points.map((p, index) => {
    const estimate = estimateLean(fixes, index);
    return {
      gpsLeanDeg: estimate.degrees,
      gpsLeanQuality: estimate.quality,
      recordedLeanDisagrees:
        p.leanDeg === null || estimate.quality !== "gps-supported" || estimate.degrees === null
          ? null
          : Math.abs(p.leanDeg - estimate.degrees) > 15,
    };
  });
  const gpsPeak = (sign: number) => {
    let best: { value: number; index: number; time: string } | null = null;
    estimates.forEach((estimate, index) => {
      if (estimate.gpsLeanQuality !== "gps-supported" || estimate.gpsLeanDeg === null) return;
      const value = sign * estimate.gpsLeanDeg;
      if (value > 0 && (!best || value > best.value)) best = { value, index, time: points[index]!.time };
    });
    return best;
  };
  return {
    ride,
    sha256,
    durationSeconds: (Date.parse(ride.endedAt) - Date.parse(ride.startedAt)) / 1000,
    sampleCount: points.length,
    coverage: {
      speedMps: count("speedMps"),
      altitudeM: count("altitudeM"),
      leanDeg: count("leanDeg"),
      lateralG: count("lateralG"),
      brakingG: count("brakingG"),
      turnRateRadS: count("turnRateRadS"),
    },
    summary: {
      maxRecordedSpeedKmh: speed ? Math.max(0, speed.value) * 3.6 : null,
      peakSpeed: speed,
      peakLeft: peak("leanDeg", identity, true),
      peakRight: peak("leanDeg", negate, true),
      peakLateral: peak("lateralG", Math.abs),
      peakBraking: peak("brakingG", identity, true),
      peakAcceleration: peak("brakingG", negate, true),
      peakTurnRate: peak("turnRateRadS", Math.abs),
      minAltitudeM: peak("altitudeM", negate)?.sample.altitudeM ?? null,
      maxAltitudeM: peak("altitudeM", identity)?.value ?? null,
    },
    leanReanalysis: {
      method: LEAN_METHOD,
      gpsSupported: estimates.filter((e) => e.gpsLeanQuality === "gps-supported").length,
      lowSpeed: estimates.filter((e) => e.gpsLeanQuality === "low-speed").length,
      unavailable: estimates.filter((e) => e.gpsLeanQuality === "unavailable").length,
      disagreementCount: estimates.filter((e) => e.recordedLeanDisagrees === true).length,
      peakLeft: gpsPeak(1),
      peakRight: gpsPeak(-1),
    },
    offset,
    nextOffset: limit > 0 && end < points.length ? end : null,
    samples: points.slice(offset, end).map((p, i) => ({ ...p, ...estimates[offset + i]! })),
  };
}

/** A remote client has no access to server files. Return lossless, bounded pieces of the uploaded XML instead. */
export function recordedGpxChunk(store: Store, which?: string, offset = 0, maxChars = 8192) {
  const { ride, gpx, sha256 } = readRecordedRide(store, which);
  if (offset > gpx.length) throw new Error(`GPX offset exceeds its ${gpx.length} characters.`);
  const lowSurrogate = (i: number) => {
    const c = gpx.charCodeAt(i);
    return c >= 0xdc00 && c <= 0xdfff;
  };
  if (lowSurrogate(offset)) throw new Error("GPX offset splits a Unicode character; use the previous nextOffset.");
  let end = Math.min(gpx.length, offset + maxChars);
  if (lowSurrogate(end)) end--;
  return {
    rideId: ride.id,
    sha256,
    filename: `${ride.id}.gpx`,
    totalChars: gpx.length,
    offset,
    nextOffset: end < gpx.length ? end : null,
    gpx: gpx.slice(offset, end),
  };
}
