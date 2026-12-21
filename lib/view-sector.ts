import { elevationAt, type ElevationGrid } from './elevation';
import { AZIMUTH_BINS, binOf, footprintSpan, type SkylineResult } from './skyline';
import type { Building } from './types';

/**
 * A view in the landscape-planning sense needs a direction, not only a position: this module
 * narrows the 360° skyline to a cone of vision. It finds the direction where most of the
 * natural ridge is still visible, and for any direction it works out how tall each building
 * in the cone may be before it rises above that ridge.
 */

/** Width of the cone of vision in degrees, roughly what a person takes in without turning. */
export const VIEW_WIDTH = 60;
/**
 * Widths on offer. 60° is the cone of vision of perspective drawing, a convention rather than
 * a limit of the eye, so the narrower and wider cones are there to test how much the results
 * depend on it.
 */
export const VIEW_WIDTHS = [40, 60, 90];

const RAD = Math.PI / 180;
const COMPASS = ['북', '북동', '동', '남동', '남', '남서', '서', '북서'];

/** Eight-wind name of an azimuth (degrees clockwise from north). */
export function compassName(azimuth: number): string {
  return COMPASS[Math.round((((azimuth % 360) + 360) % 360) / 45) % 8];
}

export interface ViewSector {
  /** Centre of the cone, degrees clockwise from north */
  center: number;
  width: number;
  /** First azimuth bin of the cone and how many bins it holds */
  firstBin: number;
  binCount: number;
  /** Bins in the cone with a natural ridge, and those where no building rises above it */
  ridgeBins: number;
  visibleRidgeBins: number;
  /** visibleRidgeBins / ridgeBins, 0 when the cone holds no ridge */
  preservation: number;
  /** Mean elevation angle of the ridge over the cone's ridge bins (deg) */
  ridgeAngle: number;
  /** Sum of the ridge angle over the visible ridge bins: how much ridge is actually seen */
  visibleRidge: number;
  /** Sum of the ridge angle over all ridge bins: how much ridge there is to see */
  totalRidge: number;
  /** Buildings that form the silhouette above the ridge inside the cone */
  intrudingIds: Set<string>;
}

function normalize(azimuth: number): number {
  return ((azimuth % 360) + 360) % 360;
}

/** True when bin `i` lies inside the cone. */
export function inSector(sector: Pick<ViewSector, 'firstBin' | 'binCount'>, i: number): boolean {
  return (((i - sector.firstBin) % AZIMUTH_BINS) + AZIMUTH_BINS) % AZIMUTH_BINS < sector.binCount;
}

/** The azimuth bins a cone covers: its first bin and how many follow. */
export function sectorSpan(center: number, width = VIEW_WIDTH): Pick<ViewSector, 'firstBin' | 'binCount'> {
  return {
    firstBin: binOf(normalize(center - width / 2)),
    binCount: Math.max(1, Math.round((width / 360) * AZIMUTH_BINS)),
  };
}

/** Skyline measures restricted to the cone centred on `center`. */
export function sectorOf(result: SkylineResult, center: number, width = VIEW_WIDTH): ViewSector {
  const { firstBin, binCount } = sectorSpan(center, width);
  const intrudingIds = new Set<string>();
  let ridgeBins = 0;
  let visibleRidgeBins = 0;
  let visibleRidge = 0;
  let totalRidge = 0;
  for (let k = 0; k < binCount; k++) {
    const { terrain, ridge, building, buildingId } = result.bins[(firstBin + k) % AZIMUTH_BINS];
    const above = building > terrain && buildingId !== null;
    if (above) intrudingIds.add(buildingId as string);
    if (!ridge) continue;
    ridgeBins++;
    totalRidge += terrain;
    if (!above) {
      visibleRidgeBins++;
      visibleRidge += terrain;
    }
  }
  return {
    center: normalize(center),
    width,
    firstBin,
    binCount,
    ridgeBins,
    visibleRidgeBins,
    preservation: ridgeBins > 0 ? visibleRidgeBins / ridgeBins : 0,
    ridgeAngle: ridgeBins > 0 ? totalRidge / ridgeBins : 0,
    visibleRidge,
    totalRidge,
    intrudingIds,
  };
}

/**
 * The direction worth protecting: the cone that still shows the most ridge. Where buildings
 * hide the ridge in every direction, it falls back to the cone with the most ridge behind
 * them. Null when no ridge is in sight at all.
 */
export function bestSector(result: SkylineResult, width = VIEW_WIDTH): ViewSector | null {
  const step = 360 / AZIMUTH_BINS;
  const sectors = Array.from({ length: AZIMUTH_BINS }, (_, i) => sectorOf(result, i * step, width));
  let score = (s: ViewSector) => s.visibleRidge;
  let best = Math.max(...sectors.map(score));
  if (best <= 0) {
    score = (s) => s.totalRidge;
    best = Math.max(...sectors.map(score));
    if (best <= 0) return null;
  }
  // Many neighbouring cones contain the same stretch of ridge; take the middle of that run
  const tied = sectors.map((s) => score(s) >= best - 1e-9);
  if (tied.every(Boolean)) return sectors[0];
  const start = tied.indexOf(false);
  let runStart = -1;
  let bestStart = 0;
  let bestLength = 0;
  for (let k = 1; k <= AZIMUTH_BINS; k++) {
    const i = (start + k) % AZIMUTH_BINS;
    if (tied[i]) {
      if (runStart < 0) runStart = k;
    } else if (runStart >= 0) {
      if (k - runStart > bestLength) {
        bestLength = k - runStart;
        bestStart = runStart;
      }
      runStart = -1;
    }
  }
  return sectors[(start + bestStart + Math.floor((bestLength - 1) / 2)) % AZIMUTH_BINS];
}

/**
 * The ridge view a point would have with no buildings at all: the cone holding the most
 * ridge, as the mean ridge angle over the cone (deg). Comparable with the ridge view of the
 * best cone, which counts only the directions buildings leave clear.
 */
export function ridgePotential(result: SkylineResult, width = VIEW_WIDTH): number {
  const { binCount } = sectorSpan(0, width);
  const ridge = result.bins.map((bin) => (bin.ridge ? bin.terrain : 0));
  let sum = 0;
  for (let k = 0; k < binCount; k++) sum += ridge[k];
  let best = sum;
  // Slide the cone one bin at a time around the circle
  for (let first = 1; first < AZIMUTH_BINS; first++) {
    sum += ridge[(first + binCount - 1) % AZIMUTH_BINS] - ridge[first - 1];
    if (sum > best) best = sum;
  }
  return best / binCount;
}

export interface HeightLimit {
  /** Height (m above the building's own ground) at which its top meets the sight line to the ridge */
  allowed: number;
  /** Building height minus the allowed height; positive when it rises above the ridge */
  excess: number;
}

export interface HeightLimits {
  /** One entry per building in the cone that stands in front of a ridge */
  limits: Map<string, HeightLimit>;
  over: number;
  maxExcess: number;
  maxExcessId: string | null;
}

/**
 * For every building in the cone, the height it could reach without rising above the ridge
 * behind it: the sight line from the eye to the lowest ridge point within the building's
 * span, taken at the building's nearest edge.
 */
export function heightLimits(
  result: SkylineResult,
  buildings: Building[],
  grid: ElevationGrid | null,
  sector: ViewSector,
): HeightLimits {
  const [vx, vz] = result.viewpoint;
  const limits = new Map<string, HeightLimit>();
  let over = 0;
  let maxExcess = 0;
  let maxExcessId: string | null = null;
  for (const b of buildings) {
    const span = footprintSpan(b, vx, vz);
    if (!span) continue;
    let ridge = Infinity;
    for (let k = 0; k <= span.count; k++) {
      const i = (span.first + k) % AZIMUTH_BINS;
      if (!inSector(sector, i)) continue;
      const bin = result.bins[i];
      if (bin.ridge && bin.terrain < ridge) ridge = bin.terrain;
    }
    if (ridge === Infinity) continue;
    const sightLine = result.eyeY + span.nearest * Math.tan(ridge * RAD);
    const allowed = Math.max(0, sightLine - elevationAt(grid, b.x, b.z));
    const excess = b.height - allowed;
    limits.set(b.id, { allowed, excess });
    if (excess > 0) {
      over++;
      if (excess > maxExcess) {
        maxExcess = excess;
        maxExcessId = b.id;
      }
    }
  }
  return { limits, over, maxExcess, maxExcessId };
}
