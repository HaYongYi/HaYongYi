import { elevationAt, type ElevationGrid } from './elevation';
import { analyzeSkyline, type SkylineResult } from './skyline';
import type { Building, Road } from './types';
import { VIEW_WIDTH, VIEW_WIDTHS, bestSector, ridgePotential, sectorSpan } from './view-sector';
import { targetsInSector } from './viewpoints';

/**
 * The skyline analysis repeated over a square grid: one standing point per cell, each
 * measured exactly like a single clicked viewpoint, so the cells can be ranked from the
 * best view to the worst. A cell stands for its one sample point, not for an average
 * over the cell.
 */

/** What "a good view" is measured by. Higher is better for all three. */
export type ViewIndicator = 'ridgeView' | 'ridgeVisibility' | 'skyOpenness';

export const VIEW_INDICATORS: { key: ViewIndicator; label: string; unit: string; hint: string }[] = [
  {
    key: 'ridgeView',
    label: '최적 방향 능선 조망',
    unit: '°',
    hint: '가장 좋은 {width}° 방향에서, 건물에 가리지 않고 보이는 능선의 평균 앙각',
  },
  {
    key: 'ridgeVisibility',
    label: '능선 가시율 (360°)',
    unit: '%',
    hint: '능선이 있는 모든 방향 중 건물이 그 위로 솟지 않는 방향의 비율',
  },
  {
    key: 'skyOpenness',
    label: '하늘 개방도',
    unit: '%',
    hint: '모든 방향에서 스카이라인 위로 남는 하늘의 평균 비율',
  },
];

/** An indicator's one-line explanation, with the width of the cone of vision filled in. */
export function indicatorHint(indicator: ViewIndicator, width: number): string {
  return (VIEW_INDICATORS.find((i) => i.key === indicator)?.hint ?? '').replace('{width}', String(width));
}

export interface GridBounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

export interface GridPlan {
  /** North-west corner of the grid, and the side of one square cell (m) */
  originX: number;
  originZ: number;
  cellSize: number;
  cols: number;
  rows: number;
  /** Standing point per cell in row-major order; null where buildings cover the cell */
  points: ([number, number] | null)[];
}

export interface ViewCell {
  col: number;
  row: number;
  /** Centre of the cell */
  cx: number;
  cz: number;
  /** Point the view was measured from; null where buildings cover the whole cell */
  point: [number, number] | null;
  /** Mean visible ridge angle over the best cone (deg); 0 when no ridge can be seen */
  ridgeView: number;
  /** Share of ridge directions left clear over the full circle; null when no ridge is in sight */
  ridgeVisibility: number | null;
  skyOpenness: number;
  /** Centre of the best cone (deg clockwise from north) and the mountains it faces */
  direction: number | null;
  targets: string[];
  /** Share of the ridge inside the best cone that stays visible */
  preservation: number;
  /** Buildings that rise above the terrain line anywhere around the point */
  intrudingCount: number;
  /** The ridge view this point would have with no buildings (deg); absent in older results */
  potential?: number;
  /**
   * The directional measures for every cone width on offer, as [ridgeView, direction,
   * preservation, potential]. The fields above hold the default width; cellAtWidth swaps
   * another in.
   */
  widths?: Record<number, [number, number | null, number, number?]>;
  /** What hides the ridge around this point; absent in results from before this was recorded */
  blockers?: CellBlockers;
}

/** Upper edges (m) of the classes the nearest hiding building is sorted into, by distance and by height. */
export const BLOCKER_DISTANCE_EDGES = [10, 20, 30, 50, 75, 100, 150, 200, 300, 500];
export const BLOCKER_HEIGHT_EDGES = [6, 9, 12, 15, 20, 30, 45, 60];

/**
 * The buildings that hide the ridge from one standing point, counted over the directions
 * that have a ridge. For each hidden direction the nearest building that rises above the
 * ridge on its own is taken as the one that hides it.
 */
export interface CellBlockers {
  /** Directions with a ridge, and those of them where a building rises above it */
  ridgeBins: number;
  blocked: number;
  /** Hidden directions where no building beyond BLOCKER_NEAR rises above the ridge */
  nearOnly: number;
  /** Hidden directions where a building at least BLOCKER_TALL high rises above the ridge */
  tall: number;
  /** Median distance to the nearest hiding building (m) and its median height (m) */
  distance: number | null;
  height: number | null;
  /** Hidden directions per class of that distance and of that height (one more class than edges) */
  byDistance: number[];
  byHeight: number[];
}

const classOf = (value: number, edges: number[]) => {
  const i = edges.findIndex((edge) => value <= edge);
  return i < 0 ? edges.length : i;
};

const median = (values: number[]) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

function blockersOf(result: SkylineResult): CellBlockers {
  const byDistance = new Array<number>(BLOCKER_DISTANCE_EDGES.length + 1).fill(0);
  const byHeight = new Array<number>(BLOCKER_HEIGHT_EDGES.length + 1).fill(0);
  const distances: number[] = [];
  const heights: number[] = [];
  let ridgeBins = 0;
  let nearOnly = 0;
  let tall = 0;
  for (const bin of result.bins) {
    if (!bin.ridge) continue;
    ridgeBins++;
    if (!Number.isFinite(bin.blockerDistance)) continue;
    distances.push(bin.blockerDistance);
    heights.push(bin.blockerHeight);
    byDistance[classOf(bin.blockerDistance, BLOCKER_DISTANCE_EDGES)]++;
    byHeight[classOf(bin.blockerHeight, BLOCKER_HEIGHT_EDGES)]++;
    if (!bin.blockedBeyondNear) nearOnly++;
    if (bin.blockedByTall) tall++;
  }
  return {
    ridgeBins,
    blocked: distances.length,
    nearOnly,
    tall,
    distance: median(distances),
    height: median(heights),
    byDistance,
    byHeight,
  };
}

/** How much of the ridge view a set of cells keeps, against what they would see with no buildings. */
export interface ViewLoss {
  /** Cells that carry a potential view */
  cells: number;
  /** Mean potential and mean actual ridge view (deg) */
  potential: number;
  actual: number;
  /** Sum of actual over sum of potential: the share of the view that is left */
  retained: number;
}

export function summarizeLoss(cells: ViewCell[]): ViewLoss | null {
  let n = 0;
  let potential = 0;
  let actual = 0;
  for (const cell of cells) {
    if (cell.potential === undefined || !cell.point) continue;
    n++;
    potential += cell.potential;
    actual += cell.ridgeView;
  }
  if (n === 0) return null;
  return { cells: n, potential: potential / n, actual: actual / n, retained: potential > 0 ? actual / potential : 0 };
}

/** Building heights with a ceiling applied, for the "what if nothing were taller than this" runs. */
export function capHeights<T extends { height: number }>(buildings: T[], cap: number | null): T[] {
  if (cap === null) return buildings;
  return buildings.map((b) => (b.height > cap ? { ...b, height: cap } : b));
}

/** The hiding buildings of many cells added up, with the shares a reader would quote. */
export interface BlockerSummary {
  /** Cells that carry the record */
  cells: number;
  ridgeBins: number;
  blocked: number;
  nearOnly: number;
  tall: number;
  byDistance: number[];
  byHeight: number[];
  /** Class holding the median over all hidden directions, as [lower, upper] (m); null when nothing is hidden */
  medianDistance: [number, number | null] | null;
  medianHeight: [number, number | null] | null;
}

/**
 * The class that holds the median of classed counts, as [lower, upper] in metres. The upper
 * bound is null in the open last class. Only the class is known, not where in it the median falls.
 */
function medianClass(counts: number[], edges: number[]): [number, number | null] | null {
  const total = counts.reduce((sum, n) => sum + n, 0);
  if (total === 0) return null;
  let seen = 0;
  for (let i = 0; i < counts.length; i++) {
    seen += counts[i];
    if (seen >= total / 2) return [i === 0 ? 0 : edges[i - 1], i < edges.length ? edges[i] : null];
  }
  return null;
}

export function summarizeBlockers(cells: ViewCell[]): BlockerSummary | null {
  const summary: BlockerSummary = {
    cells: 0,
    ridgeBins: 0,
    blocked: 0,
    nearOnly: 0,
    tall: 0,
    byDistance: new Array<number>(BLOCKER_DISTANCE_EDGES.length + 1).fill(0),
    byHeight: new Array<number>(BLOCKER_HEIGHT_EDGES.length + 1).fill(0),
    medianDistance: null,
    medianHeight: null,
  };
  for (const cell of cells) {
    const b = cell.blockers;
    if (!b) continue;
    summary.cells++;
    summary.ridgeBins += b.ridgeBins;
    summary.blocked += b.blocked;
    summary.nearOnly += b.nearOnly;
    summary.tall += b.tall;
    b.byDistance.forEach((n, i) => (summary.byDistance[i] += n));
    b.byHeight.forEach((n, i) => (summary.byHeight[i] += n));
  }
  if (summary.cells === 0) return null;
  summary.medianDistance = medianClass(summary.byDistance, BLOCKER_DISTANCE_EDGES);
  summary.medianHeight = medianClass(summary.byHeight, BLOCKER_HEIGHT_EDGES);
  return summary;
}

/** Share of the classed counts at or below a limit that is one of the class edges. */
export function shareUpTo(counts: number[], edges: number[], limit: number): number {
  const total = counts.reduce((sum, n) => sum + n, 0);
  if (total === 0) return 0;
  const last = edges.indexOf(limit);
  return counts.slice(0, last + 1).reduce((sum, n) => sum + n, 0) / total;
}

/** The same cell with its directional measures taken at another cone width, when it has them. */
export function cellAtWidth(cell: ViewCell, width: number): ViewCell {
  const at = cell.widths?.[width];
  if (!at || !cell.point) return cell;
  const [ridgeView, direction, preservation, potential] = at;
  return {
    ...cell,
    ridgeView,
    direction,
    preservation,
    potential: potential ?? cell.potential,
    targets: direction === null ? [] : targetsInSector(cell.point, sectorSpan(direction, width)),
  };
}

/** Candidate standing points per cell side: the centre first, then a lattice around it. */
const CANDIDATES_PER_SIDE = 5;
/** A standing point keeps at least this distance (m) from every building box. */
const CLEARANCE = 1;
const BUCKET = 50;

export function gridDimensions(bounds: GridBounds, cellSize: number): { cols: number; rows: number } {
  return {
    cols: Math.max(1, Math.ceil((bounds.maxX - bounds.minX) / cellSize)),
    rows: Math.max(1, Math.ceil((bounds.maxZ - bounds.minZ) / cellSize)),
  };
}

/** Offsets inside a unit cell, nearest to the centre first. */
function candidateOffsets(): [number, number][] {
  const offsets: [number, number][] = [];
  for (let i = 0; i < CANDIDATES_PER_SIDE; i++) {
    for (let j = 0; j < CANDIDATES_PER_SIDE; j++) {
      offsets.push([(i + 0.5) / CANDIDATES_PER_SIDE - 0.5, (j + 0.5) / CANDIDATES_PER_SIDE - 0.5]);
    }
  }
  return offsets.sort((a, b) => Math.hypot(a[0], a[1]) - Math.hypot(b[0], b[1]));
}

/**
 * Lays the grid over the bounds, centred on them, and picks one standing point per cell:
 * the centre when it is clear of buildings, otherwise the nearest clear lattice point.
 */
export function planGrid(bounds: GridBounds, cellSize: number, buildings: Building[]): GridPlan {
  const { cols, rows } = gridDimensions(bounds, cellSize);
  const originX = (bounds.minX + bounds.maxX) / 2 - (cols * cellSize) / 2;
  const originZ = (bounds.minZ + bounds.maxZ) / 2 - (rows * cellSize) / 2;

  // Buildings bucketed by their box, so a point is tested against its neighbours only
  const buckets = new Map<number, Building[]>();
  const key = (bx: number, bz: number) => bx * 100003 + bz;
  for (const b of buildings) {
    if (b.underground) continue;
    const x0 = Math.floor((b.x - b.width / 2 - CLEARANCE) / BUCKET);
    const x1 = Math.floor((b.x + b.width / 2 + CLEARANCE) / BUCKET);
    const z0 = Math.floor((b.z - b.depth / 2 - CLEARANCE) / BUCKET);
    const z1 = Math.floor((b.z + b.depth / 2 + CLEARANCE) / BUCKET);
    for (let bx = x0; bx <= x1; bx++) {
      for (let bz = z0; bz <= z1; bz++) {
        const k = key(bx, bz);
        const list = buckets.get(k);
        if (list) list.push(b);
        else buckets.set(k, [b]);
      }
    }
  }
  const blocked = (x: number, z: number) => {
    const list = buckets.get(key(Math.floor(x / BUCKET), Math.floor(z / BUCKET)));
    if (!list) return false;
    return list.some(
      (b) => Math.abs(x - b.x) < b.width / 2 + CLEARANCE && Math.abs(z - b.z) < b.depth / 2 + CLEARANCE,
    );
  };

  const offsets = candidateOffsets();
  const points: ([number, number] | null)[] = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const cx = originX + (col + 0.5) * cellSize;
      const cz = originZ + (row + 0.5) * cellSize;
      const free = offsets.find(([ox, oz]) => !blocked(cx + ox * cellSize, cz + oz * cellSize));
      points.push(free ? [cx + free[0] * cellSize, cz + free[1] * cellSize] : null);
    }
  }
  return { originX, originZ, cellSize, cols, rows, points };
}

/** Measures the view from one cell's standing point. */
export function analyzeCell(
  plan: GridPlan,
  index: number,
  buildings: Building[],
  grid: ElevationGrid | null,
  eyeHeight: number,
): ViewCell {
  const col = index % plan.cols;
  const row = Math.floor(index / plan.cols);
  const point = plan.points[index];
  const cell: ViewCell = {
    col,
    row,
    cx: plan.originX + (col + 0.5) * plan.cellSize,
    cz: plan.originZ + (row + 0.5) * plan.cellSize,
    point,
    ridgeView: 0,
    ridgeVisibility: null,
    skyOpenness: 0,
    direction: null,
    targets: [],
    preservation: 0,
    intrudingCount: 0,
  };
  if (!point) return cell;

  const result = analyzeSkyline(point, buildings, grid, eyeHeight);
  // The skyline is worked out once; each cone width only re-reads it
  cell.widths = {};
  for (const width of VIEW_WIDTHS) {
    const sector = bestSector(result, width);
    const potential = ridgePotential(result, width);
    cell.widths[width] = sector
      ? [sector.visibleRidge / sector.binCount, sector.center, sector.preservation, potential]
      : [0, null, 0, potential];
  }
  cell.potential = cell.widths[VIEW_WIDTH][3];
  const best = bestSector(result, VIEW_WIDTH);
  cell.blockers = blockersOf(result);
  cell.skyOpenness = result.metrics.skyOpenness;
  cell.intrudingCount = result.metrics.intrudingCount;
  if (result.bins.some((b) => b.ridge)) {
    cell.ridgeVisibility = 1 - result.metrics.naturalViewObstruction;
  }
  if (best) {
    cell.ridgeView = best.visibleRidge / best.binCount;
    cell.direction = best.center;
    cell.targets = targetsInSector(point, best);
    cell.preservation = best.preservation;
  }
  return cell;
}

/** The cell's value for an indicator, in the indicator's display unit. Null when it has none. */
export function cellValue(cell: ViewCell, indicator: ViewIndicator): number | null {
  if (!cell.point) return null;
  if (indicator === 'ridgeView') return cell.ridgeView;
  if (indicator === 'skyOpenness') return cell.skyOpenness * 100;
  return cell.ridgeVisibility === null ? null : cell.ridgeVisibility * 100;
}

/**
 * Why a cell is kept out of a ranking: too near the model's edge, on sloping ground, or on
 * open ground with too few buildings around it to count as part of the built-up city.
 */
export type ExcludeReason = 'edge' | 'slope' | 'open';

/**
 * Which cells a ranking covers. The two tests are independent: a limit on terrain relief keeps
 * foothills out, and the built-up test keeps out ground with neither buildings nor a street.
 */
export interface ViewScope {
  /** Largest terrain relief (m) within FLAT_RADIUS a cell may have; null for no limit */
  maxRelief: number | null;
  builtOnly: boolean;
}

/** Relief limits on offer (m): none, gentle slopes, flat ground. */
export const RELIEF_LIMITS: (number | null)[] = [null, 30, 15];

/** A cell is built up when buildings cover at least this share of the ground within the radius (m). */
export const BUILT_MIN_COVERAGE = 0.15;
export const BUILT_RADIUS = 150;

/** What surrounds a cell's standing point: terrain relief (m) and building coverage (0–1). */
export interface CellSetting {
  relief: number;
  coverage: number;
  /** Distance (m) to the nearest road centreline; Infinity when none is within ROAD_REACH */
  road: number;
  /** Name of the nearest named road within reach, and of the nearest named building; '' when none */
  roadName: string;
  landmark: string;
}

/** A point this close (m) to a road centreline stands on a street, however empty its surroundings. */
export const ROAD_NEAR = 40;
/** Roads farther than this (m) are not looked for. */
export const ROAD_REACH = 100;

/**
 * True for a cell of the built-up city: enough buildings around it, whatever the slope, or a
 * street underfoot on flat ground. The second test keeps wide avenues and squares, where
 * little of the ground nearby is built on; it stops at flat ground so that roads climbing a
 * mountain do not count as city.
 */
export function isBuiltUp(setting: CellSetting): boolean {
  return (
    setting.coverage >= BUILT_MIN_COVERAGE || (setting.relief <= FLAT_MAX_RELIEF && setting.road <= ROAD_NEAR)
  );
}

export interface RoadFix {
  /** Distance (m) to the nearest road centreline; Infinity when none is within ROAD_REACH */
  distance: number;
  /** Name of the nearest named road within reach, or '' */
  name: string;
}

/** The nearest road to any point, up to ROAD_REACH: its distance, and the nearest road that has a name. */
export function roadLookup(roads: Road[]): (x: number, z: number) => RoadFix {
  type Segment = [number, number, number, number, string];
  const buckets = new Map<number, Segment[]>();
  const key = (bx: number, bz: number) => bx * 100003 + bz;
  for (const road of roads) {
    const name = road.name.trim();
    for (let i = 0; i + 1 < road.points.length; i++) {
      const [x1, z1] = road.points[i];
      const [x2, z2] = road.points[i + 1];
      const segment: Segment = [x1, z1, x2, z2, name];
      // A long segment is filed under every bucket it passes through
      const steps = Math.max(1, Math.ceil(Math.hypot(x2 - x1, z2 - z1) / (ROAD_REACH / 2)));
      let last = NaN;
      for (let s = 0; s <= steps; s++) {
        const k = key(
          Math.floor((x1 + ((x2 - x1) * s) / steps) / ROAD_REACH),
          Math.floor((z1 + ((z2 - z1) * s) / steps) / ROAD_REACH),
        );
        if (k === last) continue;
        last = k;
        const list = buckets.get(k);
        if (list) list.push(segment);
        else buckets.set(k, [segment]);
      }
    }
  }
  return (x, z) => {
    const bx = Math.floor(x / ROAD_REACH);
    const bz = Math.floor(z / ROAD_REACH);
    let nearest = Infinity;
    let named = Infinity;
    let name = '';
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        for (const [x1, z1, x2, z2, roadName] of buckets.get(key(bx + dx, bz + dz)) ?? []) {
          const lengthSquared = (x2 - x1) ** 2 + (z2 - z1) ** 2;
          const t = lengthSquared > 0 ? Math.min(1, Math.max(0, ((x - x1) * (x2 - x1) + (z - z1) * (z2 - z1)) / lengthSquared)) : 0;
          const distance = Math.hypot(x - (x1 + (x2 - x1) * t), z - (z1 + (z2 - z1) * t));
          if (distance < nearest) nearest = distance;
          if (roadName && distance < named) {
            named = distance;
            name = roadName;
          }
        }
      }
    }
    return { distance: nearest <= ROAD_REACH ? nearest : Infinity, name: named <= ROAD_REACH ? name : '' };
  };
}

/** Buildings with a real name are searched this far (m) for a landmark to name a place by. */
export const LANDMARK_REACH = 150;

/**
 * The nearest named building to any point, within LANDMARK_REACH. Buildings the import could
 * not name (stored as "Building <id>") are passed over.
 */
export function landmarkLookup(buildings: Building[]): (x: number, z: number) => string {
  const buckets = new Map<number, { x: number; z: number; name: string }[]>();
  const key = (bx: number, bz: number) => bx * 100003 + bz;
  for (const b of buildings) {
    const name = b.name.trim();
    if (!name || name.startsWith('Building ')) continue;
    const k = key(Math.floor(b.x / LANDMARK_REACH), Math.floor(b.z / LANDMARK_REACH));
    const list = buckets.get(k);
    if (list) list.push({ x: b.x, z: b.z, name });
    else buckets.set(k, [{ x: b.x, z: b.z, name }]);
  }
  return (x, z) => {
    const bx = Math.floor(x / LANDMARK_REACH);
    const bz = Math.floor(z / LANDMARK_REACH);
    let best = LANDMARK_REACH;
    let name = '';
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        for (const b of buckets.get(key(bx + dx, bz + dz)) ?? []) {
          const distance = Math.hypot(b.x - x, b.z - z);
          if (distance <= best) {
            best = distance;
            name = b.name;
          }
        }
      }
    }
    return name;
  };
}

/** A short description of where a cell is: its road, then the nearest named building. */
export function placeLabel(setting: CellSetting | undefined): string {
  if (!setting) return '';
  return [setting.roadName, setting.landmark ? `${setting.landmark} 부근` : ''].filter(Boolean).join(' · ');
}

function footprintArea(b: Building): number {
  const ring = b.footprint;
  if (!ring || ring.length < 3) return b.width * b.depth;
  let twice = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x1, z1] = ring[i];
    const [x2, z2] = ring[(i + 1) % ring.length];
    twice += x1 * z2 - x2 * z1;
  }
  return Math.abs(twice) / 2;
}

/**
 * Building coverage around any point: the footprint area of the buildings whose reference
 * point lies within BUILT_RADIUS, over the area of that circle. Palace grounds and parks come
 * out low, street blocks high.
 */
export function coverageLookup(buildings: Building[]): (x: number, z: number) => number {
  const buckets = new Map<number, { x: number; z: number; area: number }[]>();
  const key = (bx: number, bz: number) => bx * 100003 + bz;
  for (const b of buildings) {
    if (b.underground) continue;
    const k = key(Math.floor(b.x / BUILT_RADIUS), Math.floor(b.z / BUILT_RADIUS));
    const entry = { x: b.x, z: b.z, area: footprintArea(b) };
    const list = buckets.get(k);
    if (list) list.push(entry);
    else buckets.set(k, [entry]);
  }
  const circle = Math.PI * BUILT_RADIUS * BUILT_RADIUS;
  return (x, z) => {
    const bx = Math.floor(x / BUILT_RADIUS);
    const bz = Math.floor(z / BUILT_RADIUS);
    let area = 0;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        for (const b of buckets.get(key(bx + dx, bz + dz)) ?? []) {
          if (Math.hypot(b.x - x, b.z - z) <= BUILT_RADIUS) area += b.area;
        }
      }
    }
    return Math.min(1, area / circle);
  };
}

/** Ground counts as flat when it rises and falls no more than this (m) within the radius below. */
export const FLAT_MAX_RELIEF = 15;
export const FLAT_RADIUS = 300;

/**
 * Relief around a point: highest minus lowest ground among the point and three rings of
 * samples out to FLAT_RADIUS. Small on the city floor, large on a foothill.
 */
export function terrainRelief(grid: ElevationGrid | null, x: number, z: number): number {
  let low = elevationAt(grid, x, z);
  let high = low;
  for (let ring = 1; ring <= 3; ring++) {
    const distance = (FLAT_RADIUS * ring) / 3;
    for (let k = 0; k < 8; k++) {
      const angle = (k * Math.PI) / 4;
      const height = elevationAt(grid, x + Math.sin(angle) * distance, z - Math.cos(angle) * distance);
      if (height < low) low = height;
      if (height > high) high = height;
    }
  }
  return high - low;
}

export interface BarScale {
  /** Value one block of a bar stands for, in the indicator's display unit */
  step: number;
  steps: number;
}

const NICE_STEPS = [0.1, 0.2, 0.25, 0.5, 1, 2, 2.5, 4, 5, 10, 20, 25, 50];

/**
 * The scale of the stepped bar chart: how much one block is worth. Percentages run from 0 to
 * 100; the ridge view runs from 0 to its largest value, with the block rounded up to a round
 * number so the blocks can be counted.
 */
export function barScale(indicator: ViewIndicator, max: number, steps: number): BarScale {
  if (indicator !== 'ridgeView') return { step: 100 / steps, steps };
  const needed = max / steps;
  return { step: NICE_STEPS.find((s) => s >= needed - 1e-9) ?? Math.ceil(needed), steps };
}

/** Number of blocks a value fills: none at zero, one for anything up to the first step. */
export function barBlocks(value: number | null, scale: BarScale): number {
  if (value === null || value <= 0) return 0;
  return Math.min(scale.steps, Math.ceil(value / scale.step - 1e-9));
}

export interface ViewRanking {
  /** Cells with a value, best first */
  ranked: ViewCell[];
  best: ViewCell[];
  /** Worst first */
  worst: ViewCell[];
  /** Cells left out of the ranking altogether */
  excluded: Map<ViewCell, ExcludeReason>;
  min: number;
  max: number;
  mean: number;
}

export interface RankOptions {
  /** How many places to list at each end */
  count?: number;
  /** Listed places keep at least this many cells between them, so neighbours do not fill the list */
  separation?: number;
  /** Why a cell is left out of the ranking, or null to keep it */
  exclude?: (cell: ViewCell) => ExcludeReason | null;
}

/**
 * Orders the cells by the indicator. Ties are broken by the other measures, so a row of
 * fully blocked cells still comes out in a stable, meaningful order. The best and worst
 * lists are places rather than cells: a cell next to one already listed is skipped.
 */
export function rankCells(cells: ViewCell[], indicator: ViewIndicator, options: RankOptions = {}): ViewRanking {
  const { count = 5, separation = 3, exclude } = options;
  const excluded = new Map<ViewCell, ExcludeReason>();
  if (exclude) {
    for (const cell of cells) {
      const reason = exclude(cell);
      if (reason) excluded.set(cell, reason);
    }
  }
  const value = (c: ViewCell) => cellValue(c, indicator) as number;
  const ranked = cells
    .filter((c) => !excluded.has(c) && cellValue(c, indicator) !== null)
    .sort(
      (a, b) =>
        value(b) - value(a) ||
        b.ridgeView - a.ridgeView ||
        (b.ridgeVisibility ?? 0) - (a.ridgeVisibility ?? 0) ||
        b.skyOpenness - a.skyOpenness ||
        a.row - b.row ||
        a.col - b.col,
    );
  const near = (a: ViewCell, b: ViewCell) => Math.max(Math.abs(a.col - b.col), Math.abs(a.row - b.row)) < separation;
  const pick = (ordered: ViewCell[], taken: ViewCell[]) => {
    const picked: ViewCell[] = [];
    for (const cell of ordered) {
      if (picked.length >= count) break;
      if (!picked.some((p) => near(p, cell)) && !taken.some((t) => near(t, cell))) picked.push(cell);
    }
    return picked;
  };
  const best = pick(ranked, []);
  // Never list the same place as both best and worst
  const worst = pick([...ranked].reverse(), best);
  const values = ranked.map(value);
  return {
    ranked,
    best,
    worst,
    excluded,
    min: values.length > 0 ? values[values.length - 1] : 0,
    max: values.length > 0 ? values[0] : 0,
    mean: values.length > 0 ? values.reduce((sum, v) => sum + v, 0) / values.length : 0,
  };
}

/**
 * Zones: neighbouring cells that all rank in the top share of an indicator are read as one
 * place, so the map can outline "where the view is" instead of leaving thousands of cells
 * to the eye. ZONE_SHARES are the shares on offer; a zone smaller than ZONE_MIN_AREA (m²)
 * is a stray cell and is dropped.
 */
export const ZONE_SHARES = [0.05, 0.1, 0.2];
export const ZONE_MIN_AREA = 10000;

export interface ViewZone {
  cells: ViewCell[];
  /** Cell with the highest value, which gives the zone its name */
  peak: ViewCell;
  mean: number;
  max: number;
  /** Ground area (m²) */
  area: number;
  /** Outer edges of the zone as [x1, z1, x2, z2], one per cell side that faces outward */
  outline: [number, number, number, number][];
}

export interface ViewZones {
  /** Lowest value a cell needs to belong to a zone */
  threshold: number;
  /** Largest total value first */
  zones: ViewZone[];
}

export function findZones(ranking: ViewRanking, indicator: ViewIndicator, cellSize: number, share: number): ViewZones {
  const { ranked, min, max } = ranking;
  if (ranked.length === 0 || max <= min) return { threshold: max, zones: [] };
  const value = (c: ViewCell) => cellValue(c, indicator) as number;
  const threshold = value(ranked[Math.min(ranked.length - 1, Math.max(0, Math.ceil(ranked.length * share) - 1))]);
  const key = (col: number, row: number) => `${col},${row}`;
  // Cells at the lowest value are never part of a zone, however large the share
  const open = new Map<string, ViewCell>();
  for (const cell of ranked) {
    if (value(cell) < threshold || value(cell) <= min) break;
    open.set(key(cell.col, cell.row), cell);
  }
  const minCells = Math.max(1, Math.ceil(ZONE_MIN_AREA / (cellSize * cellSize)));
  const half = cellSize / 2;
  const sides: [number, number, number, number, number, number][] = [
    [-1, 0, -half, -half, -half, half],
    [1, 0, half, -half, half, half],
    [0, -1, -half, -half, half, -half],
    [0, 1, -half, half, half, half],
  ];
  const zones: ViewZone[] = [];
  for (const start of [...open.values()]) {
    if (!open.has(key(start.col, start.row))) continue;
    open.delete(key(start.col, start.row));
    const cells = [start];
    for (let i = 0; i < cells.length; i++) {
      for (const [dc, dr] of sides) {
        const next = open.get(key(cells[i].col + dc, cells[i].row + dr));
        if (!next) continue;
        open.delete(key(next.col, next.row));
        cells.push(next);
      }
    }
    if (cells.length < minCells) continue;
    const inside = new Set(cells.map((c) => key(c.col, c.row)));
    const outline: ViewZone['outline'] = [];
    for (const c of cells) {
      for (const [dc, dr, x1, z1, x2, z2] of sides) {
        if (!inside.has(key(c.col + dc, c.row + dr))) outline.push([c.cx + x1, c.cz + z1, c.cx + x2, c.cz + z2]);
      }
    }
    const values = cells.map(value);
    const peak = cells.reduce((best, c) => (value(c) > value(best) ? c : best), cells[0]);
    zones.push({
      cells,
      peak,
      mean: values.reduce((sum, v) => sum + v, 0) / values.length,
      max: value(peak),
      area: cells.length * cellSize * cellSize,
      outline,
    });
  }
  zones.sort((a, b) => b.mean * b.cells.length - a.mean * a.cells.length);
  return { threshold, zones };
}
