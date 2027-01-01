/** Keep this versioned estimator in sync with mobile-motoride/src/core/leanEstimate.ts. */
export const LEAN_METHOD = "gps-course-v1" as const;
export type LeanQuality = "gps-supported" | "low-speed" | "unavailable";
export interface LeanPoint {
  lat: number;
  lon: number;
  time: number;
  speedMps: number | null;
  accuracyM?: number | null;
}
export interface LeanEstimate {
  degrees: number | null;
  quality: LeanQuality;
}
const unavailable: LeanEstimate = { degrees: null, quality: "unavailable" };
const rad = Math.PI / 180;
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const usable = (p: LeanPoint) =>
  Number.isFinite(p.lat) &&
  Math.abs(p.lat) <= 90 &&
  Number.isFinite(p.lon) &&
  Math.abs(p.lon) <= 180 &&
  Number.isFinite(p.time) &&
  p.speedMps !== null &&
  Number.isFinite(p.speedMps) &&
  p.speedMps >= 0 &&
  (p.accuracyM == null || (Number.isFinite(p.accuracyM) && p.accuracyM >= 0 && p.accuracyM <= 15));

function chord(a: LeanPoint, b: LeanPoint) {
  const x = 6371000 * wrap((b.lon - a.lon) * rad) * Math.cos(((a.lat + b.lat) * rad) / 2);
  const y = 6371000 * (b.lat - a.lat) * rad;
  return { distance: Math.hypot(x, y), course: Math.atan2(x, y) };
}

/** Centered, approximately 4-second path window. No inference through missing/poor fixes or large time gaps.
 * Estimates equilibrium lean in a coordinated turn, never actual roll or a slide. */
export function estimateLean(points: readonly LeanPoint[], index: number): LeanEstimate {
  const p = points[index];
  if (!p || !usable(p)) return unavailable;
  if (p.speedMps! < 5) return { degrees: 0, quality: "low-speed" };
  const side = (direction: -1 | 1): LeanPoint | null => {
    let last = p;
    for (let i = index + direction; i >= 0 && i < points.length; i += direction) {
      const q = points[i]!;
      const gap = direction * (q.time - last.time);
      const age = direction * (q.time - p.time);
      if (!usable(q) || q.speedMps! < 5 || gap <= 0 || gap > 2500 || age > 3500) return null;
      last = q;
      if (age >= 1500) return q;
    }
    return null;
  };
  const a = side(-1),
    b = side(1);
  if (!a || !b) return unavailable;
  const before = chord(a, p),
    after = chord(p, b);
  const plausible = (q: LeanPoint, d: number) => {
    const expected = (((p.speedMps! + q.speedMps!) / 2) * Math.abs(p.time - q.time)) / 1000;
    return (
      d >= 8 && d >= 2 * Math.max(p.accuracyM ?? 0, q.accuracyM ?? 0) && d >= 0.6 * expected && d <= 1.4 * expected
    );
  };
  if (!plausible(a, before.distance) || !plausible(b, after.distance)) return unavailable;
  const change = wrap(before.course - after.course);
  if (Math.abs(change) > Math.PI / 2) return unavailable;
  const rate = change / ((b.time - a.time) / 2000);
  const degrees = Math.atan((p.speedMps! * rate) / 9.81) / rad;
  if (Math.abs(degrees) > 70) return unavailable;
  return { degrees, quality: "gps-supported" };
}
