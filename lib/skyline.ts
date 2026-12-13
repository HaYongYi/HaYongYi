import { elevationAt, type ElevationGrid } from './elevation';
import type { Building } from './types';

/**
 * Skyline analysis from one viewpoint, after Karimimoshaver & Derakhshan (2026):
 * the physical skyline (building heights against the terrain ridge) is reduced to
 * measurable visual variables — skyline intrusion, natural-view obstruction, silhouette
 * complexity, visual dominance, clustering and sky openness. No perception survey is
 * involved; the numbers describe the physical–visual layer only.
 */

export const AZIMUTH_BINS = 360;
/** Default eye height above ground (m), a standing pedestrian. */
export const EYE_HEIGHT = 1.6;
/** Buildings farther than this (m) are left out of the silhouette. */
export const BUILDING_RANGE = 4000;
/** Terrain profile is sampled out to this distance (m). */
export const TERRAIN_RANGE = 12000;
const TERRAIN_STEP = 45;
/** A terrain line steeper than this (deg) counts as a visible natural ridge. */
export const RIDGE_MIN_ANGLE = 1;
/**
 * The ground that forms the terrain line has to be at least this far away (m) to count as a
 * ridge. Nearer than that it is the slope the viewer stands on, not a mountain in the view.
 */
export const RIDGE_MIN_DISTANCE = 500;
/**
 * What hides the ridge is sorted by these two limits: a building within BLOCKER_NEAR (m) is
 * "right in front", and one at least BLOCKER_TALL (m) high, about ten storeys, is a tall one.
 */
export const BLOCKER_NEAR = 100;
export const BLOCKER_TALL = 30;
/** Intrusion runs no wider than this (deg) count as solitary, wider ones as clustered. */
const SOLITARY_MAX_WIDTH = 3;
/** Minimum prominence (deg) for a bump in the silhouette to count as a peak. */
const PEAK_PROMINENCE = 0.5;

export interface SkylineBin {
  /** Elevation angle of the terrain line, degrees above the horizon */
  terrain: number;
  /** True when the terrain line here is a ridge: high enough, and formed by distant ground */
  ridge: boolean;
  /** Elevation angle of the highest building, degrees above the horizon (−90 when none) */
  building: number;
  /** Building that forms the silhouette in this bin */
  buildingId: string | null;
  /**
   * The nearest building that rises above the terrain line here on its own: its distance (m)
   * and its height above its ground (m). Infinity and 0 when no building does.
   */
  blockerDistance: number;
  blockerHeight: number;
  /** True when some building beyond BLOCKER_NEAR also rises above the terrain line here */
  blockedBeyondNear: boolean;
  /** True when some building at least BLOCKER_TALL high rises above the terrain line here */
  blockedByTall: boolean;
}

export interface SkylineMetrics {
  /** Share of all directions where a building forms the skyline (above terrain) */
  buildingSkylineShare: number;
  /** Among directions with a natural ridge (distant, high enough), share where buildings rise above it */
  naturalViewObstruction: number;
  /** Number of peaks in the combined silhouette */
  peaks: number;
  /** Mean absolute change of the silhouette angle between neighbouring bins (deg) */
  roughness: number;
  /** Mean of (90° − skyline angle) / 90° over all directions */
  skyOpenness: number;
  /** Highest building angle and the building responsible */
  dominantAngle: number;
  dominantBuildingId: string | null;
  /** Runs of consecutive intrusion bins */
  intrusionRuns: number;
  solitaryRuns: number;
  clusteredRuns: number;
  /** Buildings that form the silhouette anywhere, and those that cross the terrain line */
  visibleCount: number;
  intrudingCount: number;
}

export interface SkylineResult {
  viewpoint: [number, number];
  /** Eye height above the ground at the viewpoint (m), and the resulting eye elevation */
  eyeHeight: number;
  eyeY: number;
  bins: SkylineBin[];
  metrics: SkylineMetrics;
  visibleIds: Set<string>;
  intrudingIds: Set<string>;
}

const DEG = 180 / Math.PI;

/** Azimuth in degrees clockwise from north. The city frame has x east and z south. */
export function azimuthOf(dx: number, dz: number): number {
  const a = Math.atan2(dx, -dz) * DEG;
  return a < 0 ? a + 360 : a;
}

export function binOf(azimuth: number): number {
  return ((Math.floor((azimuth / 360) * AZIMUTH_BINS) % AZIMUTH_BINS) + AZIMUTH_BINS) % AZIMUTH_BINS;
}

function insideGrid(grid: ElevationGrid, x: number, z: number): boolean {
  const col = (x - grid.originX) / grid.stepX;
  const row = (z - grid.originZ) / grid.stepZ;
  return col >= 0 && row >= 0 && col <= grid.ncols - 1 && row <= grid.nrows - 1;
}

/**
 * Terrain line per azimuth: the elevation angle of the steepest ground sample along each ray,
 * and whether that sample is far enough away to be a ridge rather than the slope underfoot.
 */
function terrainProfile(
  grid: ElevationGrid | null,
  vx: number,
  vz: number,
  eyeY: number,
): { angles: number[]; ridge: boolean[] } {
  const angles = new Array<number>(AZIMUTH_BINS).fill(0);
  const ridge = new Array<boolean>(AZIMUTH_BINS).fill(false);
  if (!grid) return { angles, ridge };
  for (let i = 0; i < AZIMUTH_BINS; i++) {
    const az = ((i + 0.5) / AZIMUTH_BINS) * 2 * Math.PI;
    const sx = Math.sin(az);
    const sz = -Math.cos(az);
    let best = -90;
    let bestDistance = 0;
    for (let s = TERRAIN_STEP; s <= TERRAIN_RANGE; s += TERRAIN_STEP) {
      const x = vx + sx * s;
      const z = vz + sz * s;
      if (!insideGrid(grid, x, z)) break;
      const angle = Math.atan2(elevationAt(grid, x, z) - eyeY, s) * DEG;
      if (angle > best) {
        best = angle;
        bestDistance = s;
      }
    }
    angles[i] = Math.max(best, 0);
    ridge[i] = best >= RIDGE_MIN_ANGLE && bestDistance >= RIDGE_MIN_DISTANCE;
  }
  return { angles, ridge };
}

/** Where a building sits in the 360° view: distance to its nearest point and the bins it covers. */
export interface FootprintSpan {
  /** Distance (m) from the viewpoint to the nearest point of the footprint box */
  nearest: number;
  /** First azimuth bin covered, and how many further bins follow it (wrapping at north) */
  first: number;
  count: number;
}

/**
 * Azimuth span of a building's footprint box seen from the viewpoint. Null when the
 * building is underground, out of range, or the viewpoint stands on it.
 */
export function footprintSpan(b: Building, vx: number, vz: number): FootprintSpan | null {
  if (b.underground) return null;
  const dx = b.x - vx;
  const dz = b.z - vz;
  if (Math.hypot(dx, dz) > BUILDING_RANGE) return null;

  const halfW = b.width / 2;
  const halfD = b.depth / 2;
  // Nearest point of the footprint box to the viewpoint
  const nx = Math.min(Math.max(vx, b.x - halfW), b.x + halfW);
  const nz = Math.min(Math.max(vz, b.z - halfD), b.z + halfD);
  const nearest = Math.hypot(nx - vx, nz - vz);
  if (nearest < 1) return null; // standing inside or on the building

  // Azimuth span of the four corners, handling wrap-around at north
  const corners = [
    azimuthOf(b.x - halfW - vx, b.z - halfD - vz),
    azimuthOf(b.x + halfW - vx, b.z - halfD - vz),
    azimuthOf(b.x - halfW - vx, b.z + halfD - vz),
    azimuthOf(b.x + halfW - vx, b.z + halfD - vz),
  ];
  const center = azimuthOf(dx, dz);
  let minOffset = 0;
  let maxOffset = 0;
  for (const c of corners) {
    let offset = c - center;
    if (offset > 180) offset -= 360;
    if (offset < -180) offset += 360;
    if (offset < minOffset) minOffset = offset;
    if (offset > maxOffset) maxOffset = offset;
  }
  return {
    nearest,
    first: binOf(center + minOffset),
    count: Math.max(1, Math.round(((maxOffset - minOffset) / 360) * AZIMUTH_BINS)),
  };
}

interface BuildingProfile {
  angles: number[];
  ids: (string | null)[];
  blockerDistance: number[];
  blockerHeight: number[];
  beyondNear: boolean[];
  tall: boolean[];
}

/**
 * Fills the building silhouette: for each building in range, the azimuth span of its
 * footprint box and the elevation angle of its top at the nearest point of the box. Against
 * the terrain line it also notes, per direction, which buildings rise above that line on
 * their own: the nearest one, whether a distant one does, and whether a tall one does.
 */
function buildingProfile(
  buildings: Building[],
  grid: ElevationGrid | null,
  vx: number,
  vz: number,
  eyeY: number,
  terrain: number[],
): BuildingProfile {
  const angles = new Array<number>(AZIMUTH_BINS).fill(-90);
  const ids = new Array<string | null>(AZIMUTH_BINS).fill(null);
  const blockerDistance = new Array<number>(AZIMUTH_BINS).fill(Infinity);
  const blockerHeight = new Array<number>(AZIMUTH_BINS).fill(0);
  const beyondNear = new Array<boolean>(AZIMUTH_BINS).fill(false);
  const tall = new Array<boolean>(AZIMUTH_BINS).fill(false);

  for (const b of buildings) {
    const span = footprintSpan(b, vx, vz);
    if (!span) continue;
    const top = elevationAt(grid, b.x, b.z) + b.height;
    const angle = Math.atan2(top - eyeY, span.nearest) * DEG;
    if (angle <= 0) continue;
    for (let k = 0; k <= span.count; k++) {
      const i = (span.first + k) % AZIMUTH_BINS;
      if (angle > angles[i]) {
        angles[i] = angle;
        ids[i] = b.id;
      }
      if (angle > terrain[i]) {
        if (span.nearest < blockerDistance[i]) {
          blockerDistance[i] = span.nearest;
          blockerHeight[i] = b.height;
        }
        if (span.nearest > BLOCKER_NEAR) beyondNear[i] = true;
        if (b.height >= BLOCKER_TALL) tall[i] = true;
      }
    }
  }
  return { angles, ids, blockerDistance, blockerHeight, beyondNear, tall };
}

function countPeaks(values: number[]): number {
  let peaks = 0;
  const n = values.length;
  for (let i = 0; i < n; i++) {
    const prev = values[(i - 1 + n) % n];
    const next = values[(i + 1) % n];
    if (values[i] > prev && values[i] >= next && values[i] - Math.min(prev, next) >= PEAK_PROMINENCE) peaks++;
  }
  return peaks;
}

export function analyzeSkyline(
  viewpoint: [number, number],
  buildings: Building[],
  grid: ElevationGrid | null,
  eyeHeight = EYE_HEIGHT,
): SkylineResult {
  const [vx, vz] = viewpoint;
  const eyeY = elevationAt(grid, vx, vz) + eyeHeight;

  const terrain = terrainProfile(grid, vx, vz, eyeY);
  const profile = buildingProfile(buildings, grid, vx, vz, eyeY, terrain.angles);
  const { angles, ids } = profile;

  const bins: SkylineBin[] = terrain.angles.map((t, i) => ({
    terrain: t,
    ridge: terrain.ridge[i],
    building: angles[i],
    buildingId: ids[i],
    blockerDistance: profile.blockerDistance[i],
    blockerHeight: profile.blockerHeight[i],
    blockedBeyondNear: profile.beyondNear[i],
    blockedByTall: profile.tall[i],
  }));

  const visibleIds = new Set<string>();
  const intrudingIds = new Set<string>();
  const intrusion = new Array<boolean>(AZIMUTH_BINS).fill(false);
  const skyline = new Array<number>(AZIMUTH_BINS);
  let ridgeBins = 0;
  let obstructedRidgeBins = 0;
  let buildingBins = 0;
  let dominantAngle = 0;
  let dominantBuildingId: string | null = null;
  let opennessSum = 0;

  for (let i = 0; i < AZIMUTH_BINS; i++) {
    const { terrain: t, building: b, buildingId } = bins[i];
    const above = b > t && buildingId !== null;
    skyline[i] = Math.max(t, b, 0);
    opennessSum += (90 - skyline[i]) / 90;
    if (buildingId !== null && b > 0) visibleIds.add(buildingId);
    if (above) {
      buildingBins++;
      intrusion[i] = true;
      intrudingIds.add(buildingId as string);
    }
    if (bins[i].ridge) {
      ridgeBins++;
      if (above) obstructedRidgeBins++;
    }
    if (b > dominantAngle) {
      dominantAngle = b;
      dominantBuildingId = buildingId;
    }
  }

  // Runs of consecutive intrusion bins (circular)
  let runs = 0;
  let solitaryRuns = 0;
  let clusteredRuns = 0;
  const allIntrude = intrusion.every(Boolean);
  if (allIntrude) {
    runs = clusteredRuns = 1;
  } else {
    // Start counting from a bin without intrusion so no run is split by the wrap
    const start = intrusion.indexOf(false);
    let width = 0;
    for (let k = 1; k <= AZIMUTH_BINS; k++) {
      const i = (start + k) % AZIMUTH_BINS;
      if (intrusion[i]) {
        width++;
      } else if (width > 0) {
        runs++;
        if ((width / AZIMUTH_BINS) * 360 <= SOLITARY_MAX_WIDTH) solitaryRuns++;
        else clusteredRuns++;
        width = 0;
      }
    }
  }

  let roughnessSum = 0;
  for (let i = 0; i < AZIMUTH_BINS; i++) {
    roughnessSum += Math.abs(skyline[i] - skyline[(i + 1) % AZIMUTH_BINS]);
  }

  const metrics: SkylineMetrics = {
    buildingSkylineShare: buildingBins / AZIMUTH_BINS,
    naturalViewObstruction: ridgeBins > 0 ? obstructedRidgeBins / ridgeBins : 0,
    peaks: countPeaks(skyline),
    roughness: roughnessSum / AZIMUTH_BINS,
    skyOpenness: opennessSum / AZIMUTH_BINS,
    dominantAngle,
    dominantBuildingId,
    intrusionRuns: runs,
    solitaryRuns,
    clusteredRuns,
    visibleCount: visibleIds.size,
    intrudingCount: intrudingIds.size,
  };

  return { viewpoint, eyeHeight, eyeY, bins, metrics, visibleIds, intrudingIds };
}
