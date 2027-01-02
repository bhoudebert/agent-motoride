import type { LatLon } from "./geometry.ts";
import { haversineKm } from "./tools/geo.ts";

/**
 * A waypoint that the router reaches by a dead-end street, or a side road, makes a spur: the leg before it goes in
 * and the leg after it comes back along the same road. A rider sees a useless out-and-back (a church, a cemetery, a
 * village centre a kilometre off the road). `retraceAtWaypoint` measures it; the caller moves the waypoint to the junction.
 */
const STEP_KM = 0.01;
/** The two legs are on the same road when they stay this close: both follow the same edges, so it is a loose bound. */
const SAME_ROAD_KM = 0.025;
/** Shorter than this is the geocoder's offset from the road, not a spur. */
export const MIN_SPUR_KM = 0.1;
/** How far past the waypoint the route may go before it turns back, still one detour. */
const MAX_GAP_KM = 1.5;

interface Walk {
  points: LatLon[];
  at: number[];
}

function walkOf(points: LatLon[]): Walk {
  const at = [0];
  for (let i = 1; i < points.length; i++) at.push(at[i - 1]! + haversineKm(points[i - 1]!, points[i]!));
  return { points, at };
}

/** The point `km` along the walk, interpolated inside its segment. */
function pointAt({ points, at }: Walk, km: number): LatLon {
  let lo = 1;
  let hi = at.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (at[mid]! < km) lo = mid + 1;
    else hi = mid;
  }
  const span = at[lo]! - at[lo - 1]!;
  const t = span > 0 ? Math.min(1, Math.max(0, (km - at[lo - 1]!) / span)) : 0;
  const a = points[lo - 1]!;
  const b = points[lo]!;
  return { lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t };
}

/**
 * How the route goes in and comes back at a waypoint: the road it arrived on, followed again in the other direction by the leg
 * after the waypoint, either at once or after going on a little (to a turning loop, a roundabout) past it. `before` ends at the
 * waypoint, `after` starts at it. Returns the length of the road shared, the distance from the waypoint to the tip of the detour
 * (one way) and the junction where the route leaves that road, or null when the route goes on past the waypoint.
 */
export function retraceAtWaypoint(before: LatLon[], after: LatLon[]): { km: number; junction: LatLon } | null {
  if (before.length < 2 || after.length < 2) return null;
  const back = walkOf([...before].reverse());
  const forth = walkOf(after);
  const backLength = back.at.at(-1)!;
  const forthLength = forth.at.at(-1)!;
  let best: { shared: number; gap: number } | null = null;
  // The way back may start `gap` km into the leg after the waypoint: the detour goes that far out, then returns.
  for (let gap = 0; gap <= MAX_GAP_KM && gap < forthLength; gap += STEP_KM) {
    let shared = 0;
    for (let t = STEP_KM; t <= backLength && gap + t <= forthLength; t += STEP_KM) {
      if (haversineKm(pointAt(back, t), pointAt(forth, gap + t)) > SAME_ROAD_KM) break;
      shared = t;
    }
    if (shared >= MIN_SPUR_KM && (!best || shared > best.shared + STEP_KM)) best = { shared, gap };
  }
  if (!best) return null;
  return {
    km: Math.round((best.shared + best.gap / 2) * 100) / 100,
    junction: pointAt(back, best.shared),
  };
}
