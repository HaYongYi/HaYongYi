'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { Building, Road } from '@/lib/types';
import { CATEGORY_ORDER, CATEGORY_SWATCH, categorize, categoryColor, type BuildingCategory } from '@/lib/building-category';
import { CONGESTION_COLORS, CONGESTION_LEVELS, congestionColor, type AreaCongestion } from '@/lib/congestion';
import { areaColor, areaRegions } from '@/lib/area-cells';
import { tilesCovering, type TerrainTile } from '@/lib/terrain-tiles';
import { elevationAt, type ElevationGrid } from '@/lib/elevation';
import { floodScreening, type FloodClass } from '@/lib/flood-risk';
import { submergedCells } from '@/lib/water-level';
import { findEvacuationRoute, type EvacuationRoute, type Shelter } from '@/lib/evacuation';
import { AZIMUTH_BINS, EYE_HEIGHT, analyzeSkyline, type SkylineResult } from '@/lib/skyline';
import {
  VIEW_WIDTH,
  VIEW_WIDTHS,
  bestSector,
  heightLimits,
  inSector,
  sectorOf,
  type HeightLimits,
  type ViewSector,
} from '@/lib/view-sector';
import SkylinePanel from '@/components/SkylinePanel';
import ViewpointTable, { type ViewpointRow } from '@/components/ViewpointTable';
import { VIEWPOINTS, targetsInSector, type NamedViewpoint } from '@/lib/viewpoints';
import { lonLatToMeters } from '@/lib/geo';
import {
  analyzeCell,
  capHeights,
  cellAtWidth,
  barBlocks,
  barScale,
  cellValue,
  findZones,
  VIEW_INDICATORS,
  ZONE_SHARES,
  gridDimensions,
  FLAT_MAX_RELIEF,
  coverageLookup,
  isBuiltUp,
  landmarkLookup,
  roadLookup,
  planGrid,
  rankCells,
  terrainRelief,
  type CellSetting,
  type ExcludeReason,
  type ViewScope,
  type GridPlan,
  type ViewZone,
  type ViewCell,
  type ViewIndicator,
  type ViewRanking,
} from '@/lib/view-grid';
import ViewGridCompare from '@/components/ViewGridCompare';
import type { GridMessage, GridRequest } from '@/lib/view-grid.worker';
import ViewGridPanel, {
  downloadGridCsv,
  VIEW_BEST_COLOR,
  VIEW_EMPTY_COLOR,
  VIEW_RAMP,
  VIEW_WORST_COLOR,
  type ViewGridDisplay,
  type ViewGridProgress,
  type ViewGridResult,
} from '@/components/ViewGridPanel';

interface CityViewerProps {
  buildings: Building[];
  roads?: Road[];
  congestion?: AreaCongestion[];
}

/** Radius of the crowd disc drawn for each area, in meters. */
const CROWD_RADIUS = 350;

/** Road surface sits just above the ground plane so it is not hidden by z-fighting. */
const ROAD_Y = 0.3;
/** Roads are cut into pieces this long (m) so each piece follows the ground. */
const ROAD_PIECE_LENGTH = 10;
const DEFAULT_ROAD_WIDTH = 8;
/** Area tint sits between the roads and the crowd discs. */
const AREA_Y = 0.04;
/** Base map sits just above the ground and under the roads. */
const TERRAIN_Y = 0.01;
/** Satellite imagery sits a little above the base map so it wins if both are on. */
const IMAGERY_Y = 0.015;
/** Flood screening tint sits just above the imagery. */
const FLOOD_Y = 0.05;
const FLOOD_COLORS: Record<FloodClass, string> = { primary: '#d7301f', low: '#8ecae6', dense: '#1d3f8a' };
const FLOOD_LABELS: Record<FloodClass, string> = { primary: '1급 후보 (저지대+밀집)', low: '저지대', dense: '밀집' };
const FLOOD_CLASSES: FloodClass[] = ['primary', 'low', 'dense'];
/** Water surface sits above the other ground layers. */
const WATER_Y = 0.08;
const WATER_COLOR = '#2b7bb9';
/** Water level slider range in meters. */
const WATER_MAX = 50;
const WATER_STEP = 0.5;
const ROAD_COLOR = '#5d6571';
const BASEMENT_COLOR = '#6f9bc2';
const GROUND_OPACITY_WITH_BASEMENT = 0.2;
const BUILDING_OPACITY_WITH_BASEMENT = 0.3;
/** With the view grid's "fade buildings" on, the city turns into a faint ghost so the grid reads first. */
const BUILDING_OPACITY_FADED = 0.14;

/** With the basement view on, buildings and ground turn translucent so underground volumes show through. */
function setTranslucent(material: THREE.MeshStandardMaterial, on: boolean, opacity: number) {
  material.transparent = on;
  material.opacity = on ? opacity : 1;
  material.depthWrite = !on;
  material.needsUpdate = true;
}

const BACKGROUND = '#e9edf2';
const HOVER_EMISSIVE = '#4cc9f0';
const SELECTED_EMISSIVE = '#ff7a3d';
/** Skyline analysis tints: buildings crossing the terrain line, and buildings on the silhouette */
const INTRUDE_EMISSIVE = '#d7301f';
const VISIBLE_EMISSIVE = '#ffb703';
/** Height-limit view: buildings inside the cone that stay below the sight line to the ridge */
const WITHIN_EMISSIVE = '#2a9d8f';
const SECTOR_COLOR = '#7b2cbf';
const LIMIT_SURFACE_COLOR = '#4361ee';
/** How far (m) the cone outline and the height-limit surface are drawn from the viewpoint */
const SECTOR_REACH = 1500;
/** Eye-level view: near clipping plane (m) and how far ahead of the eye the orbit pivot sits (m) */
const EYE_NEAR = 1.5;
const EYE_PIVOT = 1;

/** The skyline analysis as the scene needs it: the full result, the cone in use, and its height limits. */
interface SkylineView {
  result: SkylineResult;
  sector: ViewSector | null;
  limits: HeightLimits | null;
}
/** Pointer travel (px) above which a press is treated as a camera drag, not a click. */
const CLICK_TOLERANCE = 4;

/** View grid: cells float just above the roads so the colour shows along the streets. */
const VIEW_GRID_Y = 0.6;
/** Cell sizes (m) on offer; only those giving a workable number of cells are shown. */
const VIEW_GRID_SIZES = [25, 50, 100, 250, 500, 1000];
const VIEW_GRID_MIN_CELLS = 4;
// Large enough for 50 m cells over central Seoul (about 15,000); the run happens in a worker
const VIEW_GRID_MAX_CELLS = 20000;
/** The default cell size is the finest one that stays at or under this many cells. */
const VIEW_GRID_DEFAULT_CELLS = 400;
/** Time (ms) spent on cells before the browser gets a turn to draw and take input. */
const VIEW_GRID_SLICE = 32;
/** Distance (m) kept between the places listed as best or worst, so fine grids do not list neighbours. */
const VIEW_GRID_PLACE_GAP = 300;
/** Browser storage key of the last finished run. The suffix changes with the analysis method. */
const VIEW_GRID_STORE = 'view-grid-result:v5';
/** Height ceilings (m) on offer for scenario runs: about four, seven and ten storeys. */
const VIEW_GRID_HEIGHT_CAPS = [12, 20, 30];
/**
 * Edge margins (m) on offer. Nothing is modelled beyond the edge, so views from cells near
 * it look more open than they are; those cells are always left out of the ranking, and the
 * widest margin that fits is the default.
 */
const VIEW_GRID_MARGINS = [100, 250, 500, 1000];
/** A margin is offered while twice its width stays within this share of the area's shorter side. */
const VIEW_GRID_MARGIN_SHARE = 0.6;

/** The grid result as the scene draws it: every cell coloured, the extremes numbered. */
interface ViewGridView {
  result: ViewGridResult;
  indicator: ViewIndicator;
  ranking: ViewRanking;
  display: ViewGridDisplay;
  /** Number of steps a bar is cut into */
  steps: number;
  /** Zones to highlight, each with the name shown on its label; empty when zones are off */
  zones: NamedZone[];
}
/** A zone with its rank (1 = largest total value) and the place it is named after. */
export interface NamedZone {
  zone: ViewZone;
  rank: number;
  name: string;
}
/** Only this many zones are drawn, the ones with the largest total value, so each stays readable. */
const ZONE_LABELS = 8;
/** While zones are shown, cells outside them fade to this opacity so the zones stand out. */
const ZONE_REST_OPACITY = 0.1;
const ZONE_COLOR = '#111827';
/** Shade of each box face (+x, −x, top, bottom, +z, −z), so unlit bars still read as solids. */
const BAR_FACE_SHADE = [0.8, 0.8, 1, 0.5, 0.64, 0.64];
/** Tallest bar as a share of the model's span, and the gap left between neighbouring bars. */
const BAR_MAX_HEIGHT = 0.05;
const BAR_FILL = 0.88;
/** Share of a step's height its block fills; the rest is the gap that lets the blocks be counted. */
const BAR_BLOCK_FILL = 0.8;
/** See-through enough for the buildings underneath to show. */
const BAR_OPACITY = 0.55;
/** Step counts on offer for the bar chart. */
const BAR_STEPS = [5, 10];

type Bounds = { minX: number; maxX: number; minZ: number; maxZ: number };
type BuildingMesh = THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
/** How the skyline analysis tints a building; in the height-limit view 'intrude' means over the limit */
type SkylineTint = 'intrude' | 'visible' | 'within' | null;

/**
 * Solid with its base at y = 0 and its top at y = `height`. Uses the real footprint
 * when available, otherwise a box.
 */
function createPrism(b: Building, height: number): THREE.BufferGeometry {
  if (b.footprint && b.footprint.length >= 3) {
    // Shape lives in the XY plane. After rotating -90° about X, shape y maps to -z,
    // so negate z here to keep the footprint's orientation, and extrude along +y.
    const shape = new THREE.Shape(b.footprint.map(([x, z]) => new THREE.Vector2(x - b.x, -(z - b.z))));
    const geometry = new THREE.ExtrudeGeometry(shape, { depth: height, bevelEnabled: false });
    geometry.rotateX(-Math.PI / 2);
    return geometry;
  }

  const geometry = new THREE.BoxGeometry(b.width, height, b.depth);
  geometry.translate(0, height / 2, 0);
  return geometry;
}

/** Bounds of all buildings and road centerlines, so the camera and ground cover both layers. */
function computeBounds(buildings: Building[], roads: Road[]): Bounds {
  const bounds = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
  const include = (x: number, z: number, margin: number) => {
    bounds.minX = Math.min(bounds.minX, x - margin);
    bounds.maxX = Math.max(bounds.maxX, x + margin);
    bounds.minZ = Math.min(bounds.minZ, z - margin);
    bounds.maxZ = Math.max(bounds.maxZ, z + margin);
  };
  for (const b of buildings) include(b.x, b.z, Math.max(b.width, b.depth) / 2);
  for (const road of roads) {
    for (const [x, z] of road.points) include(x, z, (road.width || DEFAULT_ROAD_WIDTH) / 2);
  }
  if (!Number.isFinite(bounds.minX)) return { minX: -250, maxX: 250, minZ: -250, maxZ: 250 };
  return bounds;
}


/**
 * Turns road centerlines into one flat triangle strip mesh. Each segment becomes a
 * quad offset by half the road width on either side of the line.
 */
function buildRoadGeometry(roads: Road[], elevation: ElevationGrid | null): THREE.BufferGeometry {
  const positions: number[] = [];
  const indices: number[] = [];

  for (const road of roads) {
    const half = (road.width > 0 ? road.width : DEFAULT_ROAD_WIDTH) / 2;
    for (let i = 0; i < road.points.length - 1; i++) {
      const [x0, z0] = road.points[i];
      const [x1, z1] = road.points[i + 1];
      const dx = x1 - x0;
      const dz = z1 - z0;
      const length = Math.hypot(dx, dz);
      if (length === 0) continue;

      // Unit normal to the segment in the XZ plane, scaled to half the width
      const nx = (-dz / length) * half;
      const nz = (dx / length) * half;
      // Each road corner sits on the ground at its own position
      const lift = (x: number, z: number) => elevationAt(elevation, x, z) + ROAD_Y;
      // Split the segment into short pieces so the road follows hills instead of cutting through them
      const pieces = Math.max(1, Math.ceil(length / ROAD_PIECE_LENGTH));
      for (let k = 0; k < pieces; k++) {
        const t0 = k / pieces;
        const t1 = (k + 1) / pieces;
        const ax = x0 + dx * t0;
        const az = z0 + dz * t0;
        const bx = x0 + dx * t1;
        const bz = z0 + dz * t1;
        const base = positions.length / 3;
        positions.push(
          ax + nx, lift(ax + nx, az + nz), az + nz,
          ax - nx, lift(ax - nx, az - nz), az - nz,
          bx + nx, lift(bx + nx, bz + nz), bz + nz,
          bx - nx, lift(bx - nx, bz - nz), bz - nz,
        );
        indices.push(base, base + 2, base + 1, base + 1, base + 2, base + 3);
      }
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

/** Map image layers served by the tile route. */
type TileLayer = 'Base' | 'Satellite';

/** One map tile as a textured grid that follows the ground, corners in the city meter frame. */
function tileGeometry(tile: TerrainTile, elevation: ElevationGrid | null, lift: number): THREE.BufferGeometry {
  const SEGMENTS = 12;
  const { west, east, north, south } = tile;
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  for (let j = 0; j <= SEGMENTS; j++) {
    for (let i = 0; i <= SEGMENTS; i++) {
      const u = i / SEGMENTS;
      const v = j / SEGMENTS; // v = 0 at the north edge
      const x = west + (east - west) * u;
      const z = north + (south - north) * v;
      positions.push(x, elevationAt(elevation, x, z) + lift, z);
      // Image top is north, so the north edge takes texture v = 1
      uvs.push(u, 1 - v);
    }
  }
  for (let j = 0; j < SEGMENTS; j++) {
    for (let i = 0; i < SEGMENTS; i++) {
      const a = j * (SEGMENTS + 1) + i;
      const b = a + 1;
      const c = a + SEGMENTS + 1;
      const d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  return geometry;
}

/**
 * A flat triangle split into a small grid, so the area tint follows hills instead of
 * floating over them. Returns the vertex positions as a flat [x, y, z] list.
 */
function drapeTriangle(a: [number, number], b: [number, number], c: [number, number], elevation: ElevationGrid | null): number[] {
  const N = 8;
  const point = (i: number, j: number) => {
    const x = a[0] + ((b[0] - a[0]) * i + (c[0] - a[0]) * j) / N;
    const z = a[1] + ((b[1] - a[1]) * i + (c[1] - a[1]) * j) / N;
    return [x, elevationAt(elevation, x, z) + AREA_Y, z];
  };
  const out: number[] = [];
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N - j; i++) {
      out.push(...point(i, j), ...point(i + 1, j), ...point(i, j + 1));
      if (i + j < N - 1) out.push(...point(i + 1, j), ...point(i + 1, j + 1), ...point(i, j + 1));
    }
  }
  return out;
}

/** Relief colors: lowest ground is light green, highest is deep green. */
const LOW_RELIEF_COLOR = '#e4f2b8';
const HIGH_RELIEF_COLOR = '#2f7a3a';

/**
 * A disc built as concentric rings of triangles, every vertex lifted to the ground height,
 * so it hugs slopes instead of cutting through them.
 */
function drapedDisc(cx: number, cz: number, radius: number, elevation: ElevationGrid | null): THREE.BufferGeometry {
  const RINGS = 10;
  const SEGMENTS = 48;
  const LIFT = 0.06;
  const positions: number[] = [];
  const indices: number[] = [];
  const push = (x: number, z: number) => positions.push(x, elevationAt(elevation, x, z) + LIFT, z);
  push(cx, cz);
  for (let r = 1; r <= RINGS; r++) {
    const d = (radius * r) / RINGS;
    for (let i = 0; i < SEGMENTS; i++) {
      const a = (i / SEGMENTS) * 2 * Math.PI;
      push(cx + Math.cos(a) * d, cz + Math.sin(a) * d);
    }
  }
  const ring = (r: number, i: number) => 1 + (r - 1) * SEGMENTS + (i % SEGMENTS);
  for (let i = 0; i < SEGMENTS; i++) indices.push(0, ring(1, i), ring(1, i + 1));
  for (let r = 1; r < RINGS; r++) {
    for (let i = 0; i < SEGMENTS; i++) {
      const a = ring(r, i);
      const b = ring(r, i + 1);
      const c = ring(r + 1, i);
      const d = ring(r + 1, i + 1);
      indices.push(a, c, b, b, c, d);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  return geometry;
}

/** The DEM as one mesh: a vertex per grid cell at its real height, colored by that height. */
function reliefGeometry(grid: ElevationGrid): THREE.BufferGeometry {
  const positions: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  const minHeight = grid.heights.reduce((min, h) => Math.min(min, h), Infinity);
  const maxHeight = grid.heights.reduce((max, h) => Math.max(max, h), -Infinity);
  const low = new THREE.Color(LOW_RELIEF_COLOR);
  const high = new THREE.Color(HIGH_RELIEF_COLOR);
  const color = new THREE.Color();
  for (let r = 0; r < grid.nrows; r++) {
    for (let c = 0; c < grid.ncols; c++) {
      const height = grid.heights[r * grid.ncols + c];
      positions.push(grid.originX + c * grid.stepX, height, grid.originZ + r * grid.stepZ);
      const t = maxHeight > minHeight ? (height - minHeight) / (maxHeight - minHeight) : 0;
      color.copy(low).lerp(high, t);
      colors.push(color.r, color.g, color.b);
    }
  }
  for (let r = 0; r < grid.nrows - 1; r++) {
    for (let c = 0; c < grid.ncols - 1; c++) {
      const a = r * grid.ncols + c;
      const b = a + 1;
      const d = a + grid.ncols;
      const e = d + 1;
      indices.push(a, d, b, b, d, e);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

type LayerKey =
  | 'buildings'
  | 'roads'
  | 'basement'
  | 'crowd'
  | 'areas'
  | 'terrain'
  | 'satellite'
  | 'relief'
  | 'flood'
  | 'water'
  | 'shelter';
type LayerState = Record<LayerKey, boolean>;
type CategoryState = Record<BuildingCategory, boolean>;

const DEFAULT_CATEGORIES: CategoryState = { 교통: true, 주거: true, 상업: true, 업무: true, 기타: true };

const DEFAULT_LAYERS: LayerState = {
  buildings: false,
  roads: true,
  basement: false,
  crowd: false,
  areas: false,
  terrain: false,
  satellite: false,
  relief: true,
  flood: false,
  water: false,
  shelter: false,
};

const LAYER_OPTIONS: { key: LayerKey; label: string; swatch: string }[] = [
  { key: 'buildings', label: '건물', swatch: '#b8bfc8' },
  { key: 'roads', label: '도로', swatch: ROAD_COLOR },
  { key: 'basement', label: '지하', swatch: BASEMENT_COLOR },
  { key: 'crowd', label: '실시간 인구', swatch: CONGESTION_COLORS['약간 붐빔'] },
  { key: 'areas', label: '권역', swatch: '#9aa7b6' },
  { key: 'terrain', label: '지형도', swatch: '#cfd8c4' },
  { key: 'satellite', label: '위성사진', swatch: '#5b7a5a' },
  { key: 'relief', label: '지형(고저)', swatch: HIGH_RELIEF_COLOR },
  { key: 'flood', label: '침수 선별', swatch: FLOOD_COLORS.primary },
  { key: 'water', label: '수위 침수', swatch: WATER_COLOR },
  { key: 'shelter', label: '대피소', swatch: '#e76f51' },
];

/** Handles the scene effect needs after it builds the scene, so toggles can update it in place. */
interface CityView {
  ground: THREE.Mesh;
  basement: THREE.Group;
  buildings: BuildingMesh[];
  roads: THREE.Mesh;
  crowd: THREE.Group;
  areas: THREE.Group;
  terrain: THREE.Group;
  satellite: THREE.Group;
  renderer: THREE.WebGLRenderer;
  relief: THREE.Mesh | null;
  buildBasement: () => void;
  buildTerrain: () => void;
  buildSatellite: () => void;
  flood: THREE.Group;
  buildFlood: () => void;
  water: THREE.Mesh;
  setWaterLevel: (level: number) => void;
  shelterGroup: THREE.Group;
  setRoute: (path: [number, number][] | null) => void;
  /** Tints silhouette and ridge-crossing buildings, draws the cone of vision and its height limits */
  applySkyline: (view: SkylineView | null) => void;
  /** Draws the view grid, or clears it when given null */
  applyViewGrid: (view: ViewGridView | null) => void;
  /** True while the view grid asks for faded buildings */
  faded: boolean;
  flyTo: (preset: ViewPreset) => void;
  flyToPoint: (x: number, z: number) => void;
  /** Looks along an azimuth from behind and above a ground point */
  flyAlong: (x: number, z: number, azimuth: number) => void;
  /** Puts the camera at the eye itself, looking along the azimuth with the given upward pitch (deg) */
  flyToEye: (x: number, z: number, eyeY: number, azimuth: number, pitch: number) => void;
}

export type ViewPreset = 'default' | 'top' | 'south' | 'north' | 'east' | 'west';

const VIEW_PRESETS: { key: ViewPreset; label: string }[] = [
  { key: 'default', label: '기본' },
  { key: 'top', label: '탑뷰' },
  { key: 'south', label: '정면(남)' },
  { key: 'north', label: '배면(북)' },
  { key: 'east', label: '동측 입면' },
  { key: 'west', label: '서측 입면' },
];

/** Camera transition length in milliseconds. */
const FLY_DURATION = 600;

/**
 * Applies layer visibility. With the basement layer on, ground and buildings turn
 * translucent so underground volumes show through.
 */
function applyLayers(view: CityView, layers: LayerState, categories: CategoryState) {
  // Underground volumes are built on first use, so startup does not pay for them
  if (layers.basement) view.buildBasement();
  if (layers.terrain) view.buildTerrain();
  view.terrain.visible = layers.terrain;
  if (layers.satellite) view.buildSatellite();
  view.satellite.visible = layers.satellite;
  if (view.relief) view.relief.visible = layers.relief;
  if (layers.flood) view.buildFlood();
  view.flood.visible = layers.flood;
  view.water.visible = layers.water;
  view.shelterGroup.visible = layers.shelter;
  view.roads.visible = layers.roads;
  view.basement.visible = layers.basement;
  view.crowd.visible = layers.crowd;
  view.areas.visible = layers.areas;
  for (const mesh of view.buildings) {
    const category = mesh.userData.category as BuildingCategory;
    mesh.visible = layers.buildings && categories[category];
    setTranslucent(
      mesh.material,
      layers.basement || view.faded,
      view.faded ? BUILDING_OPACITY_FADED : BUILDING_OPACITY_WITH_BASEMENT,
    );
  }
  setTranslucent(view.ground.material as THREE.MeshStandardMaterial, layers.basement, GROUND_OPACITY_WITH_BASEMENT);
  if (view.relief) setTranslucent(view.relief.material as THREE.MeshStandardMaterial, layers.basement, GROUND_OPACITY_WITH_BASEMENT);
  // Visibility changed, so the shadows need to be drawn again
  view.renderer.shadowMap.needsUpdate = true;
}

export default function CityViewer({ buildings, roads = [], congestion = [] }: CityViewerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<Building | null>(null);
  // Skyline analysis: while viewpointMode is on, a click on the ground sets the viewpoint
  const [viewpointMode, setViewpointMode] = useState(false);
  const viewpointModeRef = useRef(false);
  const [viewpoint, setViewpoint] = useState<[number, number] | null>(null);
  // Direction of the cone of vision in degrees; null follows the best remaining ridge view
  const [viewAzimuth, setViewAzimuth] = useState<number | null>(null);
  const [showLimits, setShowLimits] = useState(false);
  // Width of the cone of vision (deg), shared by the single viewpoint and the view grid
  const [viewWidth, setViewWidth] = useState(VIEW_WIDTH);
  // Height of the eye above the ground at the viewpoint (m)
  const [eyeHeight, setEyeHeight] = useState(EYE_HEIGHT);
  // Latest analysis, so a scene rebuild keeps its tints
  const skylineRef = useRef<SkylineView | null>(null);
  const [layers, setLayers] = useState<LayerState>(DEFAULT_LAYERS);
  const [categories, setCategories] = useState<CategoryState>(DEFAULT_CATEGORIES);
  const categoriesRef = useRef<CategoryState>(DEFAULT_CATEGORIES);
  // Read by the scene effect so a rebuild keeps the current layer state
  const layersRef = useRef<LayerState>(DEFAULT_LAYERS);
  const viewRef = useRef<CityView | null>(null);
  // Water level in meters, set from the legend slider
  const [waterLevel, setWaterLevelState] = useState(0);
  const waterLevelRef = useRef(0);
  // Shelters from public/terrain/shelters.json, as [{ name, lon, lat }]
  const [shelters, setShelters] = useState<Shelter[]>([]);
  // Route found from one building; shown only while that building is selected
  const [route, setRoute] = useState<{ building: Building; result: EvacuationRoute } | null>(null);
  const [routeMissing, setRouteMissing] = useState(false);
  useEffect(() => {
    fetch('/terrain/shelters.json')
      .then((response) => (response.ok ? (response.json() as Promise<{ name: string; lon: number; lat: number }[]>) : []))
      .then((list) =>
        setShelters(
          list.map((shelter) => {
            const [x, z] = lonLatToMeters(shelter.lon, shelter.lat);
            return { name: shelter.name, x, z };
          }),
        ),
      )
      .catch(() => setShelters([]));
  }, []);
  // Height grid from the DEM. undefined while loading, null if the file is missing.
  const [elevation, setElevation] = useState<ElevationGrid | null | undefined>(undefined);
  useEffect(() => {
    fetch('/terrain/seoul-dem.json')
      .then((response) => (response.ok ? (response.json() as Promise<ElevationGrid>) : null))
      .then(setElevation)
      .catch(() => setElevation(null));
  }, []);
  // Screening runs once per change of the inputs, not on every render
  const floodCells = useMemo(
    () => (elevation ? floodScreening(elevation, buildings, computeBounds(buildings, roads)) : []),
    [elevation, buildings, roads],
  );
  const submergedCount = useMemo(
    () => (elevation ? submergedCells(elevation, waterLevel, computeBounds(buildings, roads)).length : 0),
    [elevation, waterLevel, buildings, roads],
  );

  useEffect(() => {
    waterLevelRef.current = waterLevel;
    viewRef.current?.setWaterLevel(waterLevel);
  }, [waterLevel]);

  // The route belongs to the selected building only
  const activeRoute = route && selected && route.building.id === selected.id ? route : null;
  useEffect(() => {
    viewRef.current?.setRoute(activeRoute?.result.path ?? null);
  }, [activeRoute]);

  // Skyline analysis runs when the viewpoint changes; the scene is tinted from the result
  const skyline = useMemo(
    () =>
      viewpoint && elevation !== undefined ? analyzeSkyline(viewpoint, buildings, elevation ?? null, eyeHeight) : null,
    [viewpoint, buildings, elevation, eyeHeight],
  );
  // The cone of vision: the direction the user chose, otherwise the one that keeps the most ridge
  const autoSector = useMemo(() => (skyline ? bestSector(skyline, viewWidth) : null), [skyline, viewWidth]);
  const sector = useMemo(() => {
    if (!skyline) return null;
    return viewAzimuth === null ? autoSector : sectorOf(skyline, viewAzimuth, viewWidth);
  }, [skyline, viewAzimuth, autoSector, viewWidth]);
  const limits = useMemo(
    () => (skyline && sector && showLimits ? heightLimits(skyline, buildings, elevation ?? null, sector) : null),
    [skyline, sector, showLimits, buildings, elevation],
  );
  useEffect(() => {
    skylineRef.current = skyline ? { result: skyline, sector, limits } : null;
    viewRef.current?.applySkyline(skylineRef.current);
  }, [skyline, sector, limits]);
  // A new viewpoint starts from its own best direction again
  useEffect(() => {
    setViewAzimuth(null);
  }, [viewpoint]);
  useEffect(() => {
    viewpointModeRef.current = viewpointMode;
  }, [viewpointMode]);
  const buildingNameById = useMemo(() => new Map(buildings.map((b) => [b.id, b.name])), [buildings]);
  const nameOf = (id: string | null) => (id ? buildingNameById.get(id) ?? id : '-');

  // Comparison of the named viewpoints, computed only while the table is open
  const [tableOpen, setTableOpen] = useState(false);
  const viewpointRows = useMemo<ViewpointRow[]>(() => {
    if (!tableOpen || elevation === undefined) return [];
    return VIEWPOINTS.map((v) => {
      const result = analyzeSkyline([v.x, v.z], buildings, elevation ?? null, eyeHeight);
      const best = bestSector(result, viewWidth);
      const bestLimits = best ? heightLimits(result, buildings, elevation ?? null, best) : null;
      return {
        viewpoint: v,
        eyeHeight,
        metrics: result.metrics,
        dominantName: nameOf(result.metrics.dominantBuildingId),
        sector: best,
        targets: best ? targetsInSector([v.x, v.z], best) : [],
        limits: bestLimits,
        maxExcessName: nameOf(bestLimits?.maxExcessId ?? null),
      };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tableOpen, buildings, elevation, buildingNameById, eyeHeight, viewWidth]);

  // View grid: the same analysis repeated over a grid, to find the best and worst standing points
  const bounds = useMemo(() => computeBounds(buildings, roads), [buildings, roads]);
  const gridSizes = useMemo(
    () =>
      VIEW_GRID_SIZES.map((size) => {
        const { cols, rows } = gridDimensions(bounds, size);
        return { size, cells: cols * rows };
      }).filter((s) => s.cells >= VIEW_GRID_MIN_CELLS && s.cells <= VIEW_GRID_MAX_CELLS),
    [bounds],
  );
  const [gridOpen, setGridOpen] = useState(false);
  const [gridCellSize, setGridCellSize] = useState<number | null>(null);
  const [gridIndicator, setGridIndicator] = useState<ViewIndicator>('ridgeView');
  const shortSide = Math.min(bounds.maxX - bounds.minX, bounds.maxZ - bounds.minZ);
  // A margin has to leave a good part of the area inside it
  const gridMargins = VIEW_GRID_MARGINS.filter((m) => m * 2 <= shortSide * VIEW_GRID_MARGIN_SHARE);
  const [gridMarginChoice, setGridMarginChoice] = useState<number | null>(null);
  const gridMargin = gridMarginChoice ?? Math.max(0, ...gridMargins);
  // Tiles on the ground, or a bar chart floating above the roofs where buildings would hide them
  const [gridDisplay, setGridDisplay] = useState<ViewGridDisplay>('bars');
  const [gridSteps, setGridSteps] = useState(BAR_STEPS[0]);
  // Share of the ranked cells that count as a zone (null hides the zones), and whether buildings fade
  const [gridZoneShare, setGridZoneShare] = useState<number | null>(0.1);
  const [gridFade, setGridFade] = useState(false);
  const gridFadeRef = useRef(false);
  // Which cells are ranked: all, flat ground only, or flat ground that is built up
  const [gridScope, setGridScope] = useState<ViewScope>({ maxRelief: null, builtOnly: false });
  // The three indicators side by side; opens by itself when a run finishes
  const [compareOpen, setCompareOpen] = useState(false);
  // A run in progress: set to start, cleared when it finishes or is stopped
  const [gridRun, setGridRun] = useState<{ cellSize: number; eyeHeight: number; heightCap: number | null } | null>(null);
  // Scenario: a ceiling on every building height for the next run; null uses the real heights
  const [gridHeightCap, setGridHeightCap] = useState<number | null>(null);
  const [gridProgress, setGridProgress] = useState<ViewGridProgress | null>(null);
  const [gridResult, setGridResult] = useState<ViewGridResult | null>(null);
  const gridViewRef = useRef<ViewGridView | null>(null);
  const cellSize =
    gridCellSize ??
    (gridSizes.find((s) => s.cells <= VIEW_GRID_DEFAULT_CELLS) ?? gridSizes[gridSizes.length - 1])?.size ??
    VIEW_GRID_SIZES[VIEW_GRID_SIZES.length - 1];
  // Whether a finished run saves its CSV by itself, and whether one is waiting to be saved
  const [gridAutoSave, setGridAutoSave] = useState(true);
  const gridAutoSaveRef = useRef(true);
  const gridSavePending = useRef(false);
  useEffect(() => {
    gridAutoSaveRef.current = gridAutoSave;
  }, [gridAutoSave]);
  // Identifies the model a stored result belongs to
  const gridSignature = `${buildings.length}|${[bounds.minX, bounds.maxX, bounds.minZ, bounds.maxZ].map(Math.round).join(',')}`;
  // The run happens in a worker, so the page stays responsive and a background tab keeps its
  // speed. Where a worker cannot start, the cells are analysed here in short slices instead.
  useEffect(() => {
    if (!gridRun || elevation === undefined) return;
    const started = performance.now();
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let worker: Worker | null = null;
    const progress = (done: number, total: number) =>
      setGridProgress({
        done,
        total,
        secondsLeft: done > 0 ? (((performance.now() - started) / done) * (total - done)) / 1000 : null,
      });
    const finish = (plan: GridPlan, cells: ViewCell[]) => {
      const result = {
        plan,
        cells,
        eyeHeight: gridRun.eyeHeight,
        heightCap: gridRun.heightCap,
        finishedAt: new Date().toISOString(),
      };
      gridSavePending.current = gridAutoSaveRef.current;
      setGridResult(result);
      setCompareOpen(true);
      setGridProgress(null);
      setGridRun(null);
      // Kept in the browser too, so a reload does not lose a long run
      try {
        // Three decimals are plenty for metres, degrees and shares, and keep a fine grid within the quota
        const rounded = (_key: string, value: unknown) =>
          typeof value === 'number' ? Math.round(value * 1000) / 1000 : value;
        localStorage.setItem(VIEW_GRID_STORE, JSON.stringify({ signature: gridSignature, result }, rounded));
      } catch {
        // Storage is full or blocked; the result is still on screen
      }
    };
    const runHere = () => {
      const plan = planGrid(bounds, gridRun.cellSize, buildings);
      const capped = capHeights(buildings, gridRun.heightCap);
      const total = plan.points.length;
      const cells: ViewCell[] = [];
      const slice = () => {
        if (stopped) return;
        const until = performance.now() + VIEW_GRID_SLICE;
        while (cells.length < total && performance.now() < until) {
          cells.push(analyzeCell(plan, cells.length, capped, elevation ?? null, gridRun.eyeHeight));
        }
        if (cells.length < total) {
          progress(cells.length, total);
          timer = setTimeout(slice, 0);
        } else {
          finish(plan, cells);
        }
      };
      progress(0, total);
      timer = setTimeout(slice, 0);
    };
    try {
      worker = new Worker(new URL('../lib/view-grid.worker.ts', import.meta.url));
      worker.onmessage = (event: MessageEvent<GridMessage>) => {
        if (stopped) return;
        if (event.data.type === 'progress') progress(event.data.done, event.data.total);
        else finish(event.data.plan, event.data.cells);
      };
      worker.onerror = () => {
        worker?.terminate();
        worker = null;
        if (!stopped) runHere();
      };
      const request: GridRequest = {
        bounds,
        cellSize: gridRun.cellSize,
        eyeHeight: gridRun.eyeHeight,
        heightCap: gridRun.heightCap,
        // Only what the analysis reads, so the copy sent to the worker stays small
        buildings: buildings.map(({ id, x, z, width, depth, height, underground }) => ({
          id,
          x,
          z,
          width,
          depth,
          height,
          underground,
        })),
        grid: elevation ?? null,
      };
      worker.postMessage(request);
    } catch {
      runHere();
    }
    return () => {
      stopped = true;
      clearTimeout(timer);
      worker?.terminate();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gridRun, buildings, elevation, bounds]);
  // A result belongs to the model it was computed on: a stored one comes back only for the same model
  useEffect(() => {
    let stored: ViewGridResult | null = null;
    try {
      const saved = JSON.parse(localStorage.getItem(VIEW_GRID_STORE) ?? 'null') as {
        signature: string;
        result: ViewGridResult;
      } | null;
      if (saved && saved.signature === gridSignature && Array.isArray(saved.result?.cells)) stored = saved.result;
    } catch {
      // Unreadable storage is the same as none
    }
    setGridResult(stored);
  }, [gridSignature]);
  // The result as shown: its directional measures taken at the chosen cone width
  const gridShown = useMemo(
    () =>
      gridResult && viewWidth !== VIEW_WIDTH
        ? { ...gridResult, cells: gridResult.cells.map((cell) => cellAtWidth(cell, viewWidth)) }
        : gridResult,
    [gridResult, viewWidth],
  );
  // Terrain relief and building coverage around each standing point, worked out once per result
  const gridSettings = useMemo(() => {
    const settings = new Map<ViewCell, CellSetting>();
    if (!gridShown) return settings;
    const coverageAt = coverageLookup(buildings);
    const roadAt = roadLookup(roads);
    const landmarkAt = landmarkLookup(buildings);
    for (const cell of gridShown.cells) {
      if (!cell.point) continue;
      const [x, z] = cell.point;
      const road = roadAt(x, z);
      settings.set(cell, {
        relief: terrainRelief(elevation ?? null, x, z),
        coverage: coverageAt(x, z),
        road: road.distance,
        roadName: road.name,
        landmark: landmarkAt(x, z),
      });
    }
    return settings;
  }, [gridShown, buildings, roads, elevation]);
  // Every indicator is ranked over the same cells, so the three results can be shown together
  const gridRankings = useMemo(() => {
    if (!gridShown) return null;
    const exclude = (cell: ViewCell): ExcludeReason | null => {
      if (
        gridMargin > 0 &&
        (cell.cx - bounds.minX < gridMargin ||
          bounds.maxX - cell.cx < gridMargin ||
          cell.cz - bounds.minZ < gridMargin ||
          bounds.maxZ - cell.cz < gridMargin)
      ) {
        return 'edge';
      }
      const setting = gridSettings.get(cell);
      if (!setting) return null;
      // A relief limit keeps foothill cells out, which would otherwise take every place on the list
      if (gridScope.maxRelief !== null && setting.relief > gridScope.maxRelief) return 'slope';
      // Built-up ground only: no palace grounds, parks or bare mountainside
      if (gridScope.builtOnly && !isBuiltUp(setting)) return 'open';
      return null;
    };
    // Listed places stay a set distance apart whatever the cell size, and never closer than three cells
    const separation = Math.max(3, Math.ceil(VIEW_GRID_PLACE_GAP / gridShown.plan.cellSize));
    const rank = (indicator: ViewIndicator) => rankCells(gridShown.cells, indicator, { exclude, separation });
    return { ridgeView: rank('ridgeView'), ridgeVisibility: rank('ridgeVisibility'), skyOpenness: rank('skyOpenness') };
  }, [gridShown, gridMargin, bounds, gridScope, gridSettings]);
  const gridRanking = gridRankings ? gridRankings[gridIndicator] : null;
  const gridZones = useMemo(() => {
    if (!gridShown || !gridRanking || gridZoneShare === null) return null;
    const found = findZones(gridRanking, gridIndicator, gridShown.plan.cellSize, gridZoneShare);
    const zones: NamedZone[] = found.zones.map((zone, i) => {
      const setting = gridSettings.get(zone.peak);
      const name = setting?.landmark || setting?.roadName || (zone.peak.targets[0] ? `${zone.peak.targets[0]} 쪽` : '');
      return { zone, rank: i + 1, name };
    });
    return { threshold: found.threshold, zones: zones.slice(0, ZONE_LABELS), total: zones.length };
  }, [gridShown, gridRanking, gridIndicator, gridZoneShare, gridSettings]);
  // The CSV of a finished run is saved once its rankings exist
  useEffect(() => {
    if (!gridSavePending.current || !gridShown || !gridRankings) return;
    gridSavePending.current = false;
    downloadGridCsv(gridShown, gridRankings, gridSettings, viewWidth);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gridShown, gridRankings]);
  // Opening the page with ?grid=run starts the analysis straight away
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('grid') !== 'run') return;
    setGridOpen(true);
    setGridRun({ cellSize, eyeHeight, heightCap: null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    gridViewRef.current =
      gridOpen && gridShown && gridRanking
        ? {
            result: gridShown,
            indicator: gridIndicator,
            ranking: gridRanking,
            display: gridDisplay,
            steps: gridSteps,
            zones: gridZones?.zones ?? [],
          }
        : null;
    viewRef.current?.applyViewGrid(gridViewRef.current);
  }, [gridOpen, gridShown, gridRanking, gridIndicator, gridDisplay, gridSteps, gridZones]);
  // Buildings fade only while the grid is on screen
  useEffect(() => {
    gridFadeRef.current = gridOpen && gridFade && gridShown !== null;
    const view = viewRef.current;
    if (!view || view.faded === gridFadeRef.current) return;
    view.faded = gridFadeRef.current;
    applyLayers(view, layersRef.current, categoriesRef.current);
  }, [gridOpen, gridFade, gridShown]);
  const stopGrid = () => {
    setGridRun(null);
    setGridProgress(null);
  };
  // Read by the scene's click handler, which outlives a render
  const showCellRef = useRef<(cell: ViewCell) => void>(() => {});
  useEffect(() => {
    showCellRef.current = showCell;
  });
  const showCell = (cell: ViewCell) => {
    if (!cell.point) return;
    setViewpointMode(false);
    setViewpoint(cell.point);
    viewRef.current?.flyToPoint(cell.point[0], cell.point[1]);
  };

  const showViewpoint = (v: NamedViewpoint) => {
    setViewpointMode(false);
    setViewpoint([v.x, v.z]);
    viewRef.current?.flyToPoint(v.x, v.z);
  };

  const findRoute = (building: Building) => {
    const result = findEvacuationRoute([building.x, building.z], shelters, roads, elevation ?? null, waterLevel);
    setRoute(result ? { building, result } : null);
    setRouteMissing(!result);
  };
  // Compass ring, rotated every frame so N points to true north on screen
  const compassRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || elevation === undefined) return;

    const bounds = computeBounds(buildings, roads);
    const centerX = (bounds.minX + bounds.maxX) / 2;
    const centerZ = (bounds.minZ + bounds.maxZ) / 2;
    const span = Math.max(bounds.maxX - bounds.minX, bounds.maxZ - bounds.minZ, 100);

    // Scene, camera, renderer
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(BACKGROUND);
    scene.fog = new THREE.Fog(BACKGROUND, span * 1.5, span * 4);

    const camera = new THREE.PerspectiveCamera(45, 1, span * 0.01, span * 20);
    camera.position.set(centerX + span * 0.7, span * 0.6, centerZ + span * 0.9);

    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    // The sun does not move, so the shadow map is redrawn only when a layer changes, not every frame
    renderer.shadowMap.autoUpdate = false;
    container.appendChild(renderer.domElement);

    // Camera controls
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.target.set(centerX, 0, centerZ);
    controls.maxPolarAngle = Math.PI * 0.49;
    // Keep the model in reach: no zooming into the ground or far out past the city
    controls.minDistance = span * 0.05;
    controls.maxDistance = span * 2.5;
    controls.update();

    // Reference camera poses. z grows toward the south, so "south" puts the camera at larger z.
    const poseFor = (preset: ViewPreset): { position: THREE.Vector3; target: THREE.Vector3 } => {
      const target = new THREE.Vector3(centerX, 0, centerZ);
      const d = span * 0.9;
      switch (preset) {
        case 'top':
          return { position: new THREE.Vector3(centerX, span * 1.2, centerZ + span * 0.001), target };
        case 'south':
          return { position: new THREE.Vector3(centerX, span * 0.35, centerZ + d), target };
        case 'north':
          return { position: new THREE.Vector3(centerX, span * 0.35, centerZ - d), target };
        case 'east':
          return { position: new THREE.Vector3(centerX + d, span * 0.35, centerZ), target };
        case 'west':
          return { position: new THREE.Vector3(centerX - d, span * 0.35, centerZ), target };
        default:
          return {
            position: new THREE.Vector3(centerX + span * 0.7, span * 0.6, centerZ + span * 0.9),
            target,
          };
      }
    };

    const tween = {
      active: false,
      /** Set when a move leaves the eye-level view, so the overview limits return on arrival */
      restoreOverview: false,
      start: 0,
      fromPos: new THREE.Vector3(),
      fromTarget: new THREE.Vector3(),
      toPos: new THREE.Vector3(),
      toTarget: new THREE.Vector3(),
    };
    // The overview keeps the camera above ground and well away from its pivot; the eye-level
    // view needs the opposite, so those limits are lifted while it is on
    const overview = { near: camera.near, minDistance: controls.minDistance, maxPolarAngle: controls.maxPolarAngle };
    let eyeView = false;
    let markerWanted = false;
    const setEyeView = (on: boolean) => {
      eyeView = on;
      camera.near = on ? EYE_NEAR : overview.near;
      camera.updateProjectionMatrix();
      controls.minDistance = on ? EYE_PIVOT / 2 : overview.minDistance;
      controls.maxPolarAngle = on ? Math.PI * 0.97 : overview.maxPolarAngle;
      // The marker stands on the viewpoint and would fill the eye-level view
      viewpointMarker.visible = markerWanted && !on;
    };
    const flyTo = (preset: ViewPreset) => {
      const pose = poseFor(preset);
      tween.restoreOverview = eyeView;
      tween.fromPos.copy(camera.position);
      tween.fromTarget.copy(controls.target);
      tween.toPos.copy(pose.position);
      tween.toTarget.copy(pose.target);
      tween.start = performance.now();
      tween.active = true;
    };
    // Brings the camera to a ground point, looking at it from the south-east at street scale
    const flyToPoint = (x: number, z: number) => {
      const y = elevationAt(elevation, x, z);
      tween.restoreOverview = eyeView;
      tween.fromPos.copy(camera.position);
      tween.fromTarget.copy(controls.target);
      tween.toTarget.set(x, y, z);
      tween.toPos.set(x + 350, y + 260, z + 450);
      tween.start = performance.now();
      tween.active = true;
    };
    // Stands behind and above a ground point and looks along the azimuth, so the cone lies ahead
    const flyAlong = (x: number, z: number, azimuth: number) => {
      const y = elevationAt(elevation, x, z);
      const sx = Math.sin((azimuth * Math.PI) / 180);
      const sz = -Math.cos((azimuth * Math.PI) / 180);
      tween.restoreOverview = eyeView;
      tween.fromPos.copy(camera.position);
      tween.fromTarget.copy(controls.target);
      tween.toTarget.set(x + sx * 600, y, z + sz * 600);
      tween.toPos.set(x - sx * 550, y + 420, z - sz * 550);
      tween.start = performance.now();
      tween.active = true;
    };
    // Camera at the eye: the pivot sits just ahead of it, so dragging turns the view in place
    const flyToEye = (x: number, z: number, eyeY: number, azimuth: number, pitch: number) => {
      const yaw = (azimuth * Math.PI) / 180;
      const tilt = (pitch * Math.PI) / 180;
      setEyeView(true);
      tween.restoreOverview = false;
      tween.fromPos.copy(camera.position);
      tween.fromTarget.copy(controls.target);
      tween.toPos.set(x, eyeY, z);
      tween.toTarget.set(
        x + Math.sin(yaw) * Math.cos(tilt) * EYE_PIVOT,
        eyeY + Math.sin(tilt) * EYE_PIVOT,
        z - Math.cos(yaw) * Math.cos(tilt) * EYE_PIVOT,
      );
      tween.start = performance.now();
      tween.active = true;
    };

    // Lighting
    scene.add(new THREE.HemisphereLight('#ffffff', '#9aa5b1', 1.6));
    const sun = new THREE.DirectionalLight('#ffffff', 2);
    sun.position.set(centerX + span * 0.4, span, centerZ + span * 0.3);
    sun.target.position.set(centerX, 0, centerZ);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    const shadowHalf = span * 0.6;
    Object.assign(sun.shadow.camera, {
      left: -shadowHalf,
      right: shadowHalf,
      top: shadowHalf,
      bottom: -shadowHalf,
      far: span * 3,
    });
    scene.add(sun, sun.target);

    // Ground and grid
    const groundSize = span * 1.6;
    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(groundSize, groundSize),
      new THREE.MeshStandardMaterial({ color: '#dfe4ea', roughness: 1 }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.set(centerX, -0.01, centerZ);
    ground.receiveShadow = true;
    scene.add(ground);

    // Real ground heights, drawn over the flat plane. The plane stays underneath as the far field.
    let relief: THREE.Mesh | null = null;
    if (elevation) {
      relief = new THREE.Mesh(
        reliefGeometry(elevation),
        new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1 }),
      );
      relief.receiveShadow = true;
      scene.add(relief);
    }

    const grid = new THREE.GridHelper(groundSize, 40, '#b7c0cb', '#cfd6df');
    grid.position.set(centerX, 0, centerZ);
    scene.add(grid);

    // Roads: one merged mesh for all centerlines
    const roadGeometry = buildRoadGeometry(roads, elevation ?? null);
    const roadMaterial = new THREE.MeshStandardMaterial({
      color: ROAD_COLOR,
      roughness: 1,
      side: THREE.DoubleSide,
      // Pull roads slightly toward the camera so they win against the ground where they touch
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    const roadMesh = new THREE.Mesh(roadGeometry, roadMaterial);
    roadMesh.receiveShadow = true;
    scene.add(roadMesh);

    // Real-time crowd level per area, drawn as translucent discs draped on the ground
    const crowd = new THREE.Group();
    scene.add(crowd);
    const crowdGeometries: THREE.BufferGeometry[] = [];
    const crowdMaterials: THREE.MeshBasicMaterial[] = [];
    for (const area of congestion) {
      const material = new THREE.MeshBasicMaterial({
        color: congestionColor(area.level),
        transparent: true,
        opacity: 0.45,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      crowdMaterials.push(material);
      const geometry = drapedDisc(area.x, area.z, CROWD_RADIUS, elevation ?? null);
      crowdGeometries.push(geometry);
      crowd.add(new THREE.Mesh(geometry, material));
    }

    // Areas (권역): each area's nearest-center region as a tinted cell with an outline
    const areas = new THREE.Group();
    scene.add(areas);
    const areaGeometries: THREE.BufferGeometry[] = [];
    const areaMaterials: THREE.Material[] = [];
    // Cover the buildings and every area center, so no center falls outside the split
    const areaRect = congestion.reduce(
      (rect, area) => ({
        minX: Math.min(rect.minX, area.x),
        maxX: Math.max(rect.maxX, area.x),
        minZ: Math.min(rect.minZ, area.z),
        maxZ: Math.max(rect.maxZ, area.z),
      }),
      bounds,
    );
    for (const region of areaRegions(congestion, areaRect)) {
      if (region.points.length < 3) continue;
      // Regions are convex, so a fan from the first corner covers each one
      const positions: number[] = [];
      for (let i = 1; i < region.points.length - 1; i++) {
        positions.push(...drapeTriangle(region.points[0], region.points[i], region.points[i + 1], elevation ?? null));
      }
      const fill = new THREE.BufferGeometry();
      fill.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      const fillMaterial = new THREE.MeshBasicMaterial({
        color: region.color,
        transparent: true,
        opacity: 0.18,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      areaGeometries.push(fill);
      areaMaterials.push(fillMaterial);
      areas.add(new THREE.Mesh(fill, fillMaterial));

      const outline = new THREE.BufferGeometry().setFromPoints(
        region.points.map(([x, z]) => new THREE.Vector3(x, elevationAt(elevation, x, z) + AREA_Y + 0.01, z)),
      );
      const outlineMaterial = new THREE.LineBasicMaterial({ color: region.color });
      areaGeometries.push(outline);
      areaMaterials.push(outlineMaterial);
      areas.add(new THREE.LineLoop(outline, outlineMaterial));
    }

    // Buildings: one mesh per building, geometry already in world meters
    const city = new THREE.Group();
    scene.add(city);

    const meshes: BuildingMesh[] = [];
    // Underground-only facilities are drawn in the basement layer, not above ground
    for (const b of buildings) {
      if (b.underground) continue;
      const material = new THREE.MeshStandardMaterial({ color: categoryColor(b), roughness: 0.7, metalness: 0.05 });
      const mesh: BuildingMesh = new THREE.Mesh(createPrism(b, b.height), material);
      mesh.position.set(b.x, elevationAt(elevation, b.x, b.z), b.z);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.userData.building = b;
      mesh.userData.category = categorize(b);
      city.add(mesh);
      meshes.push(mesh);
    }

    // Underground volumes sit below ground. They are built the first time the layer turns on.
    const basement = new THREE.Group();
    scene.add(basement);
    const basementMaterial = new THREE.MeshStandardMaterial({
      color: BASEMENT_COLOR,
      transparent: true,
      opacity: 0.6,
      depthWrite: false,
    });
    const basementGeometries: THREE.BufferGeometry[] = [];
    let basementBuilt = false;
    const buildBasement = () => {
      if (basementBuilt) return;
      basementBuilt = true;
      for (const b of buildings) {
        if (!b.basementDepth) continue;
        const geometry = createPrism(b, b.basementDepth);
        geometry.translate(0, -b.basementDepth, 0);
        basementGeometries.push(geometry);
        // Footprints are built around the origin, so move each volume to its building
        const mesh = new THREE.Mesh(geometry, basementMaterial);
        mesh.position.set(b.x, elevationAt(elevation, b.x, b.z), b.z);
        basement.add(mesh);
      }
    };
    // Map image layers (지형도, 위성사진): VWorld tiles draped on the ground. Each layer loads
    // the first time its toggle turns on.
    const imageryGeometries: THREE.BufferGeometry[] = [];
    const imageryMaterials: THREE.MeshBasicMaterial[] = [];
    const imageryTextures: THREE.Texture[] = [];
    const builtLayers = new Set<TileLayer>();
    const buildImagery = (layer: TileLayer, group: THREE.Group, lift: number) => {
      if (builtLayers.has(layer)) return;
      builtLayers.add(layer);
      const loader = new THREE.TextureLoader();
      for (const tile of tilesCovering(bounds)) {
        const geometry = tileGeometry(tile, elevation ?? null, lift);
        const material = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
        loader.load(
          `/api/vworld-tile/${tile.z}/${tile.y}/${tile.x}?layer=${layer}`,
          (texture) => {
            texture.colorSpace = THREE.SRGBColorSpace;
            material.map = texture;
            material.needsUpdate = true;
            imageryTextures.push(texture);
          },
          undefined,
          () => console.warn(`[${layer}] tile ${tile.z}/${tile.y}/${tile.x} failed`),
        );
        imageryGeometries.push(geometry);
        imageryMaterials.push(material);
        group.add(new THREE.Mesh(geometry, material));
      }
    };
    const terrain = new THREE.Group();
    scene.add(terrain);
    const satellite = new THREE.Group();
    scene.add(satellite);
    const buildTerrain = () => buildImagery('Base', terrain, TERRAIN_Y);
    const buildSatellite = () => buildImagery('Satellite', satellite, IMAGERY_Y);

    // Flood screening tint over the DEM cells picked by floodScreening. Built on first use.
    const flood = new THREE.Group();
    scene.add(flood);
    const floodParts: { geometry?: THREE.BufferGeometry; material?: THREE.MeshBasicMaterial } = {};
    let floodBuilt = false;
    const buildFlood = () => {
      if (floodBuilt || !elevation) return;
      floodBuilt = true;
      const positions: number[] = [];
      const colors: number[] = [];
      const indices: number[] = [];
      const color = new THREE.Color();
      const halfX = elevation.stepX / 2;
      const halfZ = elevation.stepZ / 2;
      for (const cell of floodCells) {
        const cx = elevation.originX + cell.col * elevation.stepX;
        const cz = elevation.originZ + cell.row * elevation.stepZ;
        const base = positions.length / 3;
        // Corners in order NW, NE, SW, SE, each following the ground height
        for (const [x, z] of [
          [cx - halfX, cz - halfZ],
          [cx + halfX, cz - halfZ],
          [cx - halfX, cz + halfZ],
          [cx + halfX, cz + halfZ],
        ]) {
          positions.push(x, elevationAt(elevation, x, z) + FLOOD_Y, z);
          color.set(FLOOD_COLORS[cell.cls]);
          colors.push(color.r, color.g, color.b);
        }
        indices.push(base, base + 2, base + 1, base + 1, base + 2, base + 3);
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
      geometry.setIndex(indices);
      const material = new THREE.MeshBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.7,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      floodParts.geometry = geometry;
      floodParts.material = material;
      flood.add(new THREE.Mesh(geometry, material));
    };

    // Shelter markers and the evacuation route line. Both are replaced when their data changes.
    const shelterGroup = new THREE.Group();
    scene.add(shelterGroup);
    const markerGeometry = new THREE.CylinderGeometry(6, 6, 18, 12);
    const markerMaterial = new THREE.MeshStandardMaterial({ color: '#e76f51', roughness: 0.6 });
    for (const shelter of shelters) {
      const marker = new THREE.Mesh(markerGeometry, markerMaterial);
      marker.position.set(shelter.x, elevationAt(elevation, shelter.x, shelter.z) + 9, shelter.z);
      marker.castShadow = true;
      shelterGroup.add(marker);
    }

    const routeGroup = new THREE.Group();
    scene.add(routeGroup);
    let routeGeometry: THREE.BufferGeometry | null = null;
    const routeMaterial = new THREE.LineBasicMaterial({ color: '#ff7a3d', depthTest: false });
    const setRoute = (path: [number, number][] | null) => {
      routeGroup.clear();
      routeGeometry?.dispose();
      routeGeometry = null;
      if (!path || path.length < 2) return;
      routeGeometry = new THREE.BufferGeometry().setFromPoints(
        path.map(([x, z]) => new THREE.Vector3(x, elevationAt(elevation, x, z) + 1.5, z)),
      );
      const line = new THREE.Line(routeGeometry, routeMaterial);
      line.renderOrder = 10;
      routeGroup.add(line);
    };

    // Water surface at the chosen level. Its geometry is rebuilt whenever the level changes.
    const water = new THREE.Mesh(
      new THREE.BufferGeometry(),
      new THREE.MeshBasicMaterial({
        color: WATER_COLOR,
        transparent: true,
        opacity: 0.55,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    );
    scene.add(water);
    const setWaterLevel = (level: number) => {
      const positions: number[] = [];
      const indices: number[] = [];
      if (elevation) {
        const y = level + WATER_Y;
        for (const index of submergedCells(elevation, level, bounds)) {
          const row = Math.floor(index / elevation.ncols);
          const col = index % elevation.ncols;
          const x0 = elevation.originX + (col - 0.5) * elevation.stepX;
          const x1 = elevation.originX + (col + 0.5) * elevation.stepX;
          const z0 = elevation.originZ + (row - 0.5) * elevation.stepZ;
          const z1 = elevation.originZ + (row + 0.5) * elevation.stepZ;
          const base = positions.length / 3;
          positions.push(x0, y, z0, x1, y, z0, x0, y, z1, x1, y, z1);
          indices.push(base, base + 2, base + 1, base + 1, base + 2, base + 3);
        }
      }
      water.geometry.dispose();
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geometry.setIndex(indices);
      water.geometry = geometry;
    };
    setWaterLevel(waterLevelRef.current);

    // Skyline viewpoint marker and silhouette tints
    const viewpointMarker = new THREE.Mesh(
      new THREE.ConeGeometry(5, 14, 16),
      new THREE.MeshStandardMaterial({ color: '#7b2cbf', roughness: 0.5 }),
    );
    viewpointMarker.visible = false;
    scene.add(viewpointMarker);
    // Outline of the cone of vision on the ground, and the sight-line surface up to the ridge
    const sectorGroup = new THREE.Group();
    scene.add(sectorGroup);
    const sectorMaterial = new THREE.LineBasicMaterial({ color: SECTOR_COLOR, depthTest: false });
    const limitMaterial = new THREE.MeshBasicMaterial({
      color: LIMIT_SURFACE_COLOR,
      transparent: true,
      opacity: 0.28,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const clearSector = () => {
      for (const child of sectorGroup.children) (child as THREE.Mesh | THREE.Line).geometry.dispose();
      sectorGroup.clear();
    };
    const drawSector = ({ result, sector, limits }: SkylineView) => {
      if (!sector) return;
      const [vx, vz] = result.viewpoint;
      const binWidth = (2 * Math.PI) / AZIMUTH_BINS;
      const at = (azimuth: number, distance: number): [number, number] => [
        vx + Math.sin(azimuth) * distance,
        vz - Math.cos(azimuth) * distance,
      ];
      const draped = (x: number, z: number) => new THREE.Vector3(x, elevationAt(elevation, x, z) + 3, z);
      // Two edges and the far arc, following the ground
      const outline: THREE.Vector3[] = [];
      const startAz = sector.firstBin * binWidth;
      const endAz = startAz + sector.binCount * binWidth;
      for (let d = SECTOR_REACH; d >= 0; d -= 50) outline.push(draped(...at(startAz, d)));
      for (let d = 50; d <= SECTOR_REACH; d += 50) outline.push(draped(...at(endAz, d)));
      for (let k = sector.binCount; k >= 0; k--) outline.push(draped(...at(startAz + k * binWidth, SECTOR_REACH)));
      const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(outline), sectorMaterial);
      line.renderOrder = 10;
      sectorGroup.add(line);

      if (!limits) return;
      // One sloping strip per direction with a ridge: its height at any distance is the
      // tallest a building there may be without rising above that ridge
      const positions: number[] = [];
      for (let k = 0; k < sector.binCount; k++) {
        const i = (sector.firstBin + k) % AZIMUTH_BINS;
        if (!result.bins[i].ridge) continue;
        const ridge = result.bins[i].terrain;
        const rise = Math.tan((ridge * Math.PI) / 180) * SECTOR_REACH;
        const [ax, az] = at(i * binWidth, SECTOR_REACH);
        const [bx, bz] = at((i + 1) * binWidth, SECTOR_REACH);
        positions.push(vx, result.eyeY, vz, ax, result.eyeY + rise, az, bx, result.eyeY + rise, bz);
      }
      if (positions.length === 0) return;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      const surface = new THREE.Mesh(geometry, limitMaterial);
      surface.renderOrder = 9;
      sectorGroup.add(surface);
    };
    const skylineTint = (view: SkylineView | null, id: string): SkylineTint => {
      if (!view) return null;
      if (view.limits) {
        // Height-limit view: only buildings in the cone that stand before a ridge are tinted
        const limit = view.limits.limits.get(id);
        return !limit ? null : limit.excess > 0 ? 'intrude' : 'within';
      }
      return view.result.intrudingIds.has(id) ? 'intrude' : view.result.visibleIds.has(id) ? 'visible' : null;
    };
    const applySkyline = (view: SkylineView | null) => {
      clearSector();
      markerWanted = view !== null;
      viewpointMarker.visible = markerWanted && !eyeView;
      if (view) {
        const [vx, vz] = view.result.viewpoint;
        viewpointMarker.position.set(vx, elevationAt(elevation, vx, vz) + 7, vz);
        drawSector(view);
      }
      for (const mesh of meshes) {
        mesh.userData.skyline = skylineTint(view, (mesh.userData.building as Building).id);
        refresh(mesh);
      }
    };

    // View grid: one coloured tile per cell, and numbered badges on the best and worst cells
    const viewGridGroup = new THREE.Group();
    scene.add(viewGridGroup);
    const viewGridMaterial = new THREE.MeshBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const viewGridRestMaterial = new THREE.MeshBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: ZONE_REST_OPACITY * 2,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const badgeParts: { textures: THREE.Texture[]; materials: THREE.SpriteMaterial[] } = { textures: [], materials: [] };
    const badge = (label: string, fill: string): THREE.Sprite => {
      const size = 96;
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = size;
      const context = canvas.getContext('2d');
      if (context) {
        context.beginPath();
        context.arc(size / 2, size / 2, size / 2 - 6, 0, 2 * Math.PI);
        context.fillStyle = fill;
        context.fill();
        context.lineWidth = 7;
        context.strokeStyle = '#ffffff';
        context.stroke();
        context.fillStyle = '#ffffff';
        context.font = '700 54px system-ui, sans-serif';
        context.textAlign = 'center';
        context.textBaseline = 'middle';
        context.fillText(label, size / 2, size / 2 + 3);
      }
      const texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      // A fixed size on screen, drawn over everything, so the badges stay readable at any zoom
      const material = new THREE.SpriteMaterial({
        map: texture,
        sizeAttenuation: false,
        depthTest: false,
        depthWrite: false,
        fog: false,
      });
      badgeParts.textures.push(texture);
      badgeParts.materials.push(material);
      const sprite = new THREE.Sprite(material);
      sprite.scale.setScalar(0.045);
      sprite.renderOrder = 20;
      return sprite;
    };
    // Bar chart: one box per cell above the tallest roof, its height and colour both showing the value
    let roofTop = 0;
    for (const b of buildings) {
      if (!b.underground) roofTop = Math.max(roofTop, elevationAt(elevation, b.x, b.z) + b.height);
    }
    const barBase = roofTop + span * 0.01 + 20;
    const barGeometry = new THREE.BoxGeometry(1, 1, 1);
    barGeometry.translate(0, 0.5, 0);
    const barShades: number[] = [];
    for (const shade of BAR_FACE_SHADE) {
      for (let v = 0; v < 4; v++) barShades.push(shade, shade, shade);
    }
    barGeometry.setAttribute('color', new THREE.Float32BufferAttribute(barShades, 3));
    // Translucent and not written to depth, so the city below and the blocks behind stay visible
    const barMaterial = new THREE.MeshBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: BAR_OPACITY,
      depthWrite: false,
    });
    // Cells outside the zones, while zones are shown
    const barRestMaterial = new THREE.MeshBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: ZONE_REST_OPACITY,
      depthWrite: false,
    });
    const dropMaterial = new THREE.LineBasicMaterial({ color: '#1c2430', transparent: true, opacity: 0.55 });
    // The bars on screen and the cell behind each, so a click on a bar finds its cell
    let bars: THREE.InstancedMesh[] = [];
    const clearViewGrid = () => {
      for (const child of viewGridGroup.children) {
        // The bar chart shares one box geometry, which outlives a redraw
        if (child instanceof THREE.InstancedMesh) child.dispose();
        else if (child instanceof THREE.Mesh || child instanceof THREE.LineSegments) child.geometry.dispose();
      }
      bars = [];
      viewGridGroup.clear();
      for (const texture of badgeParts.textures) texture.dispose();
      for (const material of badgeParts.materials) material.dispose();
      badgeParts.textures = [];
      badgeParts.materials = [];
    };
    // Zones: a dark ribbon along each zone's outer edge and a name tag on its best cell. Under
    // the bar chart a faint wall drops from the ribbon to the ground, tying the floating bars
    // to the streets below. The ribbon ignores depth so it also shows through buildings.
    const zoneRibbonMaterial = new THREE.MeshBasicMaterial({
      color: ZONE_COLOR,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.92,
      depthTest: false,
      depthWrite: false,
    });
    const zoneWallMaterial = new THREE.MeshBasicMaterial({
      color: ZONE_COLOR,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.16,
      depthWrite: false,
    });
    const tag = (text: string): THREE.Sprite => {
      const height = 64;
      const canvas = document.createElement('canvas');
      const font = '700 34px system-ui, sans-serif';
      const measure = canvas.getContext('2d');
      if (measure) measure.font = font;
      canvas.width = Math.ceil((measure?.measureText(text).width ?? text.length * 30) + 40);
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (context) {
        context.fillStyle = ZONE_COLOR;
        context.beginPath();
        context.roundRect(2, 2, canvas.width - 4, height - 4, 14);
        context.fill();
        context.lineWidth = 3;
        context.strokeStyle = '#ffffff';
        context.stroke();
        context.fillStyle = '#ffffff';
        context.font = font;
        context.textAlign = 'center';
        context.textBaseline = 'middle';
        context.fillText(text, canvas.width / 2, height / 2 + 2);
      }
      const texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      const material = new THREE.SpriteMaterial({ map: texture, sizeAttenuation: false, depthTest: false, depthWrite: false, fog: false });
      badgeParts.textures.push(texture);
      badgeParts.materials.push(material);
      const sprite = new THREE.Sprite(material);
      sprite.scale.set((0.036 * canvas.width) / height, 0.036, 1);
      // Sits above its anchor, clear of a rank badge on the same cell
      sprite.center.set(0.5, -0.9);
      sprite.renderOrder = 21;
      return sprite;
    };
    /** level: height of the bar chart's base, or null to lay the outlines on the ground */
    const drawZones = (view: ViewGridView, level: number | null, anchor: (cell: ViewCell) => number) => {
      if (view.zones.length === 0) return;
      const cellSize = view.result.plan.cellSize;
      const width = Math.max(cellSize * 0.2, 6);
      const groundY = (x: number, z: number) => elevationAt(elevation, x, z) + VIEW_GRID_Y + 0.4;
      const ribbon: number[] = [];
      const wall: number[] = [];
      const quad = (target: number[], a: number[], b: number[], c: number[], d: number[]) => target.push(...a, ...b, ...c, ...a, ...c, ...d);
      for (const { zone } of view.zones) {
        for (const [x1, z1, x2, z2] of zone.outline) {
          // Short pieces, so an outline on the ground follows the slope
          const pieces = level === null ? Math.max(1, Math.ceil(cellSize / 45)) : 1;
          const alongX = z1 === z2;
          for (let i = 0; i < pieces; i++) {
            // Each piece runs half a ribbon width past the outline's ends, which closes the corners
            const from = i === 0 ? -width / 2 / cellSize : i / pieces;
            const to = i === pieces - 1 ? 1 + width / 2 / cellSize : (i + 1) / pieces;
            const ax = x1 + (x2 - x1) * from;
            const az = z1 + (z2 - z1) * from;
            const bx = x1 + (x2 - x1) * to;
            const bz = z1 + (z2 - z1) * to;
            const ay = level ?? groundY(ax, az);
            const by = level ?? groundY(bx, bz);
            const ox = alongX ? 0 : width / 2;
            const oz = alongX ? width / 2 : 0;
            quad(ribbon, [ax - ox, ay, az - oz], [bx - ox, by, bz - oz], [bx + ox, by, bz + oz], [ax + ox, ay, az + oz]);
          }
          if (level !== null) {
            quad(wall, [x1, elevationAt(elevation, x1, z1), z1], [x2, elevationAt(elevation, x2, z2), z2], [x2, level, z2], [x1, level, z1]);
          }
        }
      }
      const add = (positions: number[], material: THREE.Material, order: number) => {
        if (positions.length === 0) return;
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
        const mesh = new THREE.Mesh(geometry, material);
        mesh.renderOrder = order;
        viewGridGroup.add(mesh);
      };
      add(wall, zoneWallMaterial, 4);
      add(ribbon, zoneRibbonMaterial, 7);
      const unit = VIEW_INDICATORS.find((i) => i.key === view.indicator)?.unit ?? '';
      for (const { zone, rank, name } of view.zones) {
        const mean = zone.mean.toFixed(view.indicator === 'ridgeView' ? 1 : 0);
        const sprite = tag(`${String.fromCharCode(64 + rank)}${name ? ` ${name}` : ''} · ${mean}${unit}`);
        sprite.position.set(zone.peak.cx, anchor(zone.peak), zone.peak.cz);
        viewGridGroup.add(sprite);
      }
    };
    const applyViewGrid = (view: ViewGridView | null) => {
      clearViewGrid();
      if (!view) return;
      const { plan, cells } = view.result;
      const { min, max } = view.ranking;
      const ramp = VIEW_RAMP.map((hex) => new THREE.Color(hex));
      const empty = new THREE.Color(VIEW_EMPTY_COLOR);
      const color = new THREE.Color();
      // With zones shown, their cells are drawn in full and every other cell faintly
      const zoned = new Set<ViewCell>(view.zones.flatMap(({ zone }) => zone.cells));
      if (view.display === 'bars') {
        const shown = cells.filter((cell) => cell.point && !view.ranking.excluded.has(cell));
        const scale = barScale(view.indicator, max, view.steps);
        // Every cell has a thin plate; above it one block per step its value reaches
        const plate = Math.max(plan.cellSize * 0.04, 2);
        const unit = (span * BAR_MAX_HEIGHT) / scale.steps;
        const block = unit * BAR_BLOCK_FILL;
        const blocksOf = (cell: ViewCell) => barBlocks(cellValue(cell, view.indicator), scale);
        const topOf = (cell: ViewCell) => barBase + plate + blocksOf(cell) * unit;
        const matrix = new THREE.Matrix4();
        const side = plan.cellSize * BAR_FILL;
        const fill = (list: ViewCell[], material: THREE.Material, order: number) => {
          if (list.length === 0) return;
          const total = list.reduce((sum, cell) => sum + 1 + blocksOf(cell), 0);
          const mesh = new THREE.InstancedMesh(barGeometry, material, total);
          const owners: ViewCell[] = [];
          for (const cell of list) {
            const value = cellValue(cell, view.indicator);
            if (value === null) {
              color.copy(empty);
            } else {
              const t = max > min ? ((value - min) / (max - min)) * (ramp.length - 1) : ramp.length - 1;
              const k = Math.min(Math.floor(t), ramp.length - 2);
              color.copy(ramp[k]).lerp(ramp[k + 1], t - k);
            }
            const place = (y: number, height: number) => {
              matrix.makeScale(side, height, side).setPosition(cell.cx, y, cell.cz);
              mesh.setMatrixAt(owners.length, matrix);
              mesh.setColorAt(owners.length, color);
              owners.push(cell);
            };
            place(barBase, plate);
            for (let level = 0; level < blocksOf(cell); level++) place(barBase + plate + level * unit + (unit - block), block);
          }
          mesh.instanceMatrix.needsUpdate = true;
          if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
          mesh.computeBoundingSphere();
          mesh.renderOrder = order;
          // The cell behind each box, so a click on a bar finds its cell
          mesh.userData.cells = owners;
          viewGridGroup.add(mesh);
          bars.push(mesh);
        };
        if (zoned.size === 0) {
          fill(shown, barMaterial, 6);
        } else {
          fill(shown.filter((cell) => !zoned.has(cell)), barRestMaterial, 5);
          fill(shown.filter((cell) => zoned.has(cell)), barMaterial, 6);
        }

        // Numbered badges sit on their bars, each tied to its place on the ground by a drop line
        const drops: number[] = [];
        const markBar = (cell: ViewCell, rank: number, fill: string) => {
          if (!cell.point) return;
          const sprite = badge(String(rank), fill);
          sprite.position.set(cell.cx, topOf(cell), cell.cz);
          viewGridGroup.add(sprite);
          const [x, z] = cell.point;
          drops.push(cell.cx, barBase, cell.cz, x, elevationAt(elevation, x, z), z);
        };
        view.ranking.worst.forEach((cell, i) => markBar(cell, i + 1, VIEW_WORST_COLOR));
        view.ranking.best.forEach((cell, i) => markBar(cell, i + 1, VIEW_BEST_COLOR));
        if (drops.length > 0) {
          const geometry = new THREE.BufferGeometry();
          geometry.setAttribute('position', new THREE.Float32BufferAttribute(drops, 3));
          viewGridGroup.add(new THREE.LineSegments(geometry, dropMaterial));
        }
        drawZones(view, barBase, topOf);
        return;
      }
      // Tiles are split into smaller quads so they follow the ground, with a thin gap between cells
      const parts = Math.min(8, Math.max(1, Math.ceil(plan.cellSize / 45)));
      const inset = Math.min(2, plan.cellSize * 0.03);
      const side = plan.cellSize - 2 * inset;
      const lay = (list: ViewCell[], material: THREE.Material, order: number) => {
        if (list.length === 0) return;
        const positions: number[] = [];
        const colors: number[] = [];
        const indices: number[] = [];
        for (const cell of list) {
          const value = cellValue(cell, view.indicator);
          if (value === null) {
            color.copy(empty);
          } else {
            const t = max > min ? ((value - min) / (max - min)) * (ramp.length - 1) : ramp.length - 1;
            const i = Math.min(Math.floor(t), ramp.length - 2);
            color.copy(ramp[i]).lerp(ramp[i + 1], t - i);
          }
          const x0 = cell.cx - plan.cellSize / 2 + inset;
          const z0 = cell.cz - plan.cellSize / 2 + inset;
          const base = positions.length / 3;
          for (let r = 0; r <= parts; r++) {
            for (let c = 0; c <= parts; c++) {
              const x = x0 + (side * c) / parts;
              const z = z0 + (side * r) / parts;
              positions.push(x, elevationAt(elevation, x, z) + VIEW_GRID_Y, z);
              colors.push(color.r, color.g, color.b);
            }
          }
          for (let r = 0; r < parts; r++) {
            for (let c = 0; c < parts; c++) {
              const a = base + r * (parts + 1) + c;
              const b = a + 1;
              const d = a + parts + 1;
              indices.push(a, d, b, b, d, d + 1);
            }
          }
        }
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
        geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
        geometry.setIndex(indices);
        const tiles = new THREE.Mesh(geometry, material);
        tiles.renderOrder = order;
        viewGridGroup.add(tiles);
      };
      const tiled = cells.filter((cell) => cell.point && !view.ranking.excluded.has(cell));
      if (zoned.size === 0) {
        lay(tiled, viewGridMaterial, 5);
      } else {
        lay(tiled.filter((cell) => !zoned.has(cell)), viewGridRestMaterial, 4);
        lay(tiled.filter((cell) => zoned.has(cell)), viewGridMaterial, 5);
      }

      const mark = (cell: ViewCell, rank: number, fill: string) => {
        if (!cell.point) return;
        const sprite = badge(String(rank), fill);
        const [x, z] = cell.point;
        sprite.position.set(x, elevationAt(elevation, x, z) + VIEW_GRID_Y, z);
        viewGridGroup.add(sprite);
      };
      view.ranking.worst.forEach((cell, i) => mark(cell, i + 1, VIEW_WORST_COLOR));
      view.ranking.best.forEach((cell, i) => mark(cell, i + 1, VIEW_BEST_COLOR));
      drawZones(view, null, (cell) => elevationAt(elevation, cell.cx, cell.cz) + VIEW_GRID_Y);
    };
    applyViewGrid(gridViewRef.current);

    viewRef.current = {
      renderer,
      water,
      setWaterLevel,
      shelterGroup,
      setRoute,
      applySkyline,
      applyViewGrid,
      faded: gridFadeRef.current,
      ground,
      relief,
      basement,
      buildings: meshes,
      roads: roadMesh,
      crowd,
      areas,
      terrain,
      satellite,
      flood,
      buildBasement,
      buildTerrain,
      buildSatellite,
      buildFlood,
      flyTo,
      flyToPoint,
      flyAlong,
      flyToEye,
    };
    applyLayers(viewRef.current, layersRef.current, categoriesRef.current);

    // Hover and selection highlighting
    let hovered: BuildingMesh | null = null;
    let picked: BuildingMesh | null = null;
    // Now that the highlight state exists, restore the tints of the latest analysis
    applySkyline(skylineRef.current);

    function refresh(mesh: BuildingMesh) {
      const material = mesh.material;
      const skyline = mesh.userData.skyline as SkylineTint | undefined;
      if (mesh === picked) {
        material.emissive.set(SELECTED_EMISSIVE);
        material.emissiveIntensity = 0.45;
      } else if (mesh === hovered) {
        material.emissive.set(HOVER_EMISSIVE);
        material.emissiveIntensity = 0.3;
      } else if (skyline === 'intrude') {
        material.emissive.set(INTRUDE_EMISSIVE);
        material.emissiveIntensity = 0.6;
      } else if (skyline === 'within') {
        material.emissive.set(WITHIN_EMISSIVE);
        material.emissiveIntensity = 0.45;
      } else if (skyline === 'visible') {
        material.emissive.set(VISIBLE_EMISSIVE);
        material.emissiveIntensity = 0.25;
      } else {
        material.emissiveIntensity = 0;
      }
    }

    // Picking
    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    const pick = (event: PointerEvent) => {
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);
      const hit = raycaster.intersectObjects(meshes.filter((mesh) => mesh.visible), false)[0];
      return hit ? (hit.object as BuildingMesh) : null;
    };
    // Ground point under the pointer, on the relief when there is one, else on the flat plane
    const pickGround = (event: PointerEvent): [number, number] | null => {
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);
      const hit = raycaster.intersectObjects(relief ? [relief, ground] : [ground], false)[0];
      return hit ? [hit.point.x, hit.point.z] : null;
    };

    let pressX = 0;
    let pressY = 0;
    const canvas = renderer.domElement;

    const onPointerDown = (event: PointerEvent) => {
      pressX = event.clientX;
      pressY = event.clientY;
    };

    const onPointerMove = (event: PointerEvent) => {
      const next = pick(event);
      if (next === hovered) return;
      const previous = hovered;
      hovered = next;
      if (previous) refresh(previous);
      if (next) refresh(next);
      canvas.style.cursor = next ? 'pointer' : 'grab';
    };

    const onPointerUp = (event: PointerEvent) => {
      if (Math.hypot(event.clientX - pressX, event.clientY - pressY) > CLICK_TOLERANCE) return;
      if (viewpointModeRef.current) {
        const point = pickGround(event);
        if (point) setViewpoint(point);
        return;
      }
      // A click on a bar of the view grid opens the skyline of that cell
      if (bars.length > 0) {
        const rect = renderer.domElement.getBoundingClientRect();
        pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
        pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
        raycaster.setFromCamera(pointer, camera);
        const bar = raycaster.intersectObjects(bars, false)[0];
        const cell = bar?.instanceId !== undefined ? (bar.object.userData.cells as ViewCell[])[bar.instanceId] : undefined;
        if (cell) {
          showCellRef.current(cell);
          return;
        }
      }
      const hit = pick(event);
      const previous = picked;
      picked = hit;
      if (previous) refresh(previous);
      if (hit) refresh(hit);
      setSelected(hit ? (hit.userData.building as Building) : null);
    };

    const onPointerLeave = () => {
      const previous = hovered;
      hovered = null;
      if (previous) refresh(previous);
      canvas.style.cursor = 'grab';
    };

    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointerleave', onPointerLeave);
    canvas.style.cursor = 'grab';

    // Responsive sizing
    const resize = () => {
      const width = container.clientWidth;
      const height = container.clientHeight;
      if (width === 0 || height === 0) return;
      renderer.setSize(width, height);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(container);
    resize();

    // Render loop
    renderer.setAnimationLoop(() => {
      if (tween.active) {
        const t = Math.min((performance.now() - tween.start) / FLY_DURATION, 1);
        const eased = 1 - Math.pow(1 - t, 3);
        camera.position.lerpVectors(tween.fromPos, tween.toPos, eased);
        controls.target.lerpVectors(tween.fromTarget, tween.toTarget, eased);
        if (t >= 1) {
          tween.active = false;
          // Leaving the eye-level view: put the overview limits back once the camera has arrived
          if (tween.restoreOverview) setEyeView(false);
          tween.restoreOverview = false;
        }
      }
      controls.update();
      // World north is -z. Express it in camera space to get its on-screen direction,
      // then turn the compass ring by that angle (clockwise from screen up).
      const north = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion.clone().invert());
      if (compassRef.current) {
        const degrees = (Math.atan2(north.x, north.y) * 180) / Math.PI;
        // Only the ring turns; each letter counter-rotates in CSS so it stays upright
        compassRef.current.style.setProperty('--angle', `${degrees}deg`);
      }
      renderer.render(scene, camera);
    });

    return () => {
      renderer.setAnimationLoop(null);
      observer.disconnect();
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointerleave', onPointerLeave);
      controls.dispose();

      for (const mesh of meshes) {
        mesh.geometry.dispose();
        mesh.material.dispose();
      }
      ground.geometry.dispose();
      (ground.material as THREE.Material).dispose();
      if (relief) {
        relief.geometry.dispose();
        (relief.material as THREE.Material).dispose();
      }
      grid.dispose();
      roadGeometry.dispose();
      roadMaterial.dispose();
      for (const geometry of crowdGeometries) geometry.dispose();
      for (const material of crowdMaterials) material.dispose();
      for (const geometry of areaGeometries) geometry.dispose();
      for (const material of areaMaterials) material.dispose();
      for (const geometry of imageryGeometries) geometry.dispose();
      for (const material of imageryMaterials) material.dispose();
      for (const texture of imageryTextures) texture.dispose();
      floodParts.geometry?.dispose();
      floodParts.material?.dispose();
      water.geometry.dispose();
      (water.material as THREE.Material).dispose();
      markerGeometry.dispose();
      markerMaterial.dispose();
      viewpointMarker.geometry.dispose();
      (viewpointMarker.material as THREE.Material).dispose();
      clearSector();
      sectorMaterial.dispose();
      limitMaterial.dispose();
      clearViewGrid();
      viewGridMaterial.dispose();
      barGeometry.dispose();
      barMaterial.dispose();
      dropMaterial.dispose();
      routeGeometry?.dispose();
      routeMaterial.dispose();
      for (const geometry of basementGeometries) geometry.dispose();
      basementMaterial.dispose();
      viewRef.current = null;
      sun.shadow.map?.dispose();

      renderer.dispose();
      canvas.remove();
    };
  }, [buildings, roads, congestion, elevation, floodCells, shelters]);

  useEffect(() => {
    categoriesRef.current = categories;
    if (viewRef.current) applyLayers(viewRef.current, layersRef.current, categories);
  }, [categories]);

  useEffect(() => {
    layersRef.current = layers;
    if (viewRef.current) applyLayers(viewRef.current, layers, categoriesRef.current);
  }, [layers]);

  const aboveGround = buildings.filter((b) => !b.underground);
  const counts: Record<LayerKey, number> = {
    buildings: aboveGround.length,
    roads: roads.length,
    basement: buildings.filter((b) => b.basementDepth).length,
    crowd: congestion.length,
    areas: congestion.length,
    terrain: tilesCovering(computeBounds(buildings, roads)).length,
    satellite: tilesCovering(computeBounds(buildings, roads)).length,
    relief: elevation ? elevation.heights.length : 0,
    flood: floodCells.length,
    water: submergedCount,
    shelter: shelters.length,
  };
  const categoryCounts = Object.fromEntries(CATEGORY_ORDER.map((c) => [c, 0])) as Record<BuildingCategory, number>;
  for (const b of aboveGround) categoryCounts[categorize(b)]++;

  const toggleCategory = (category: BuildingCategory) =>
    setCategories((prev) => ({ ...prev, [category]: !prev[category] }));

  return (
    <div className="viewer">
      <div ref={containerRef} className="viewer-canvas" />
      <div className="view-presets" role="group" aria-label="시점">
        {VIEW_PRESETS.map((preset) => (
          <button key={preset.key} type="button" onClick={() => viewRef.current?.flyTo(preset.key)}>
            {preset.label}
          </button>
        ))}
        <button
          type="button"
          className={viewpointMode ? 'active' : undefined}
          aria-pressed={viewpointMode}
          onClick={() => setViewpointMode((on) => !on)}
          title="켜고 지면을 클릭하면 그 지점에서 본 스카이라인을 분석합니다"
        >
          {viewpointMode ? '시점 클릭 중…' : '스카이라인 시점'}
        </button>
      </div>
      <div className="view-presets analysis-tools" role="group" aria-label="대표 시점">
        {VIEWPOINTS.map((v) => (
          <button
            key={v.key}
            type="button"
            className={viewpoint && viewpoint[0] === v.x && viewpoint[1] === v.z ? 'active' : undefined}
            onClick={() => showViewpoint(v)}
          >
            {v.name}
          </button>
        ))}
        <button type="button" className={tableOpen ? 'active' : undefined} onClick={() => setTableOpen((on) => !on)}>
          비교표
        </button>
        <button
          type="button"
          className={gridOpen ? 'active' : undefined}
          aria-pressed={gridOpen}
          onClick={() => setGridOpen((on) => !on)}
          title="영역을 격자로 나눠 조망이 가장 좋은 곳과 나쁜 곳을 찾습니다"
        >
          조망 격자
        </button>
      </div>
      {gridOpen && (
        <ViewGridPanel
          width={bounds.maxX - bounds.minX}
          height={bounds.maxZ - bounds.minZ}
          sizes={gridSizes}
          cellSize={cellSize}
          eyeHeight={eyeHeight}
          indicator={gridIndicator}
          display={gridDisplay}
          onDisplay={setGridDisplay}
          stepChoices={BAR_STEPS}
          steps={gridSteps}
          onSteps={setGridSteps}
          zoneShare={gridZoneShare}
          zoneShares={ZONE_SHARES}
          onZoneShare={setGridZoneShare}
          zones={gridZones}
          fade={gridFade}
          onFade={setGridFade}
          progress={gridProgress}
          result={gridShown}
          rankings={gridRankings}
          viewWidth={viewWidth}
          viewWidths={VIEW_WIDTHS}
          onViewWidth={setViewWidth}
          autoSave={gridAutoSave}
          onAutoSave={setGridAutoSave}
          margins={gridMargins}
          margin={gridMargin}
          onMargin={setGridMarginChoice}
          scope={gridScope}
          onScope={setGridScope}
          settings={gridSettings}
          onCellSize={setGridCellSize}
          onEyeHeight={setEyeHeight}
          onIndicator={setGridIndicator}
          heightCap={gridHeightCap}
          heightCaps={VIEW_GRID_HEIGHT_CAPS}
          onHeightCap={setGridHeightCap}
          onRun={() => setGridRun({ cellSize, eyeHeight, heightCap: gridHeightCap })}
          onStop={stopGrid}
          onCompare={() => setCompareOpen(true)}
          onPick={showCell}
          onClose={() => {
            stopGrid();
            setGridOpen(false);
            setCompareOpen(false);
          }}
        />
      )}
      {gridOpen && compareOpen && gridShown && gridRankings && (
        <ViewGridCompare
          result={gridShown}
          viewWidth={viewWidth}
          rankings={gridRankings}
          bounds={bounds}
          roads={roads}
          margin={gridMargin}
          scope={gridScope}
          settings={gridSettings}
          onPick={(cell) => {
            setCompareOpen(false);
            showCell(cell);
          }}
          onClose={() => setCompareOpen(false)}
        />
      )}
      {tableOpen && viewpointRows.length > 0 && (
        <ViewpointTable rows={viewpointRows} onPick={showViewpoint} onClose={() => setTableOpen(false)} />
      )}
      {skyline && (
        <SkylinePanel
          result={skyline}
          sector={sector}
          autoDirection={viewAzimuth === null}
          widths={VIEW_WIDTHS}
          onWidth={setViewWidth}
          targets={sector ? targetsInSector(skyline.viewpoint, sector) : []}
          limits={limits}
          showLimits={showLimits}
          onDirection={setViewAzimuth}
          onToggleLimits={setShowLimits}
          onEyeHeight={setEyeHeight}
          onOverview={() => {
            viewRef.current?.flyAlong(skyline.viewpoint[0], skyline.viewpoint[1], sector?.center ?? 0);
          }}
          onEyeView={() => {
            // Tilt up to about the middle of the skyline in the cone, so sky and ground both show
            let top = 0;
            skyline.bins.forEach((b, i) => {
              if (!sector || inSector(sector, i)) top = Math.max(top, b.terrain, b.building);
            });
            const [vx, vz] = skyline.viewpoint;
            viewRef.current?.flyToEye(vx, vz, skyline.eyeY, sector?.center ?? 0, Math.min(top / 2, 30));
          }}
          buildingName={nameOf}
          onClose={() => {
            setViewpoint(null);
            setViewpointMode(false);
          }}
        />
      )}
      <div className="compass" aria-hidden="true">
        <div className="compass-ring" ref={compassRef}>
          <span className="compass-n">N</span>
          <span className="compass-e">E</span>
          <span className="compass-s">S</span>
          <span className="compass-w">W</span>
        </div>
      </div>
      <div className="legend" role="group" aria-label="레이어">
        <div className="legend-title">레이어</div>
        {LAYER_OPTIONS.map((option) => (
          <div key={option.key}>
            <label className="legend-item">
              <input
                type="checkbox"
                checked={layers[option.key]}
                onChange={() => setLayers((prev) => ({ ...prev, [option.key]: !prev[option.key] }))}
              />
              <span className="swatch" style={{ background: option.swatch }} aria-hidden="true" />
              <span className="label">{option.label}</span>
              <span className="count">{counts[option.key].toLocaleString()}</span>
            </label>
            {option.key === 'buildings' &&
              CATEGORY_ORDER.map((category) => (
                <label key={category} className="legend-item legend-sub">
                  <input
                    type="checkbox"
                    checked={categories[category]}
                    disabled={!layers.buildings}
                    onChange={() => toggleCategory(category)}
                  />
                  <span className="swatch" style={{ background: CATEGORY_SWATCH[category] }} aria-hidden="true" />
                  <span className="label">{category}</span>
                  <span className="count">{categoryCounts[category].toLocaleString()}</span>
                </label>
              ))}
            {option.key === 'water' && layers.water && (
              <div className="legend-item legend-sub legend-level">
                <span aria-hidden="true" />
                <input
                  type="range"
                  min={0}
                  max={WATER_MAX}
                  step={WATER_STEP}
                  value={waterLevel}
                  onChange={(event) => setWaterLevelState(Number(event.target.value))}
                  aria-label="수위 (m)"
                  style={{ gridColumn: 'span 2', width: '100%' }}
                />
                <span className="count">{waterLevel.toFixed(1)} m</span>
              </div>
            )}
            {option.key === 'flood' &&
              layers.flood &&
              FLOOD_CLASSES.map((cls) => (
                <div key={cls} className="legend-item legend-sub legend-level">
                  <span aria-hidden="true" />
                  <span className="swatch" style={{ background: FLOOD_COLORS[cls] }} aria-hidden="true" />
                  <span className="label">{FLOOD_LABELS[cls]}</span>
                  <span className="count">{floodCells.filter((cell) => cell.cls === cls).length.toLocaleString()}</span>
                </div>
              ))}
            {option.key === 'areas' &&
              layers.areas &&
              congestion.map((area, i) => (
                <div key={area.name} className="legend-item legend-sub legend-level">
                  <span aria-hidden="true" />
                  <span className="swatch" style={{ background: areaColor(i) }} aria-hidden="true" />
                  <span className="label">{area.name}</span>
                  <span className="count">{area.level || '-'}</span>
                </div>
              ))}
            {option.key === 'crowd' &&
              layers.crowd &&
              CONGESTION_LEVELS.map((level) => (
                <div key={level} className="legend-item legend-sub legend-level">
                  <span aria-hidden="true" />
                  <span className="swatch" style={{ background: congestionColor(level) }} aria-hidden="true" />
                  <span className="label">{level}</span>
                </div>
              ))}
          </div>
        ))}
      </div>
      {selected && (
        <aside className="info-panel" aria-live="polite">
          <header>
            <h2>{selected.name}</h2>
            <button type="button" onClick={() => setSelected(null)} aria-label="Close details">
              ×
            </button>
          </header>
          <dl>
            <dt>Usage</dt>
            <dd>{selected.usage}</dd>
            <dt>Height</dt>
            <dd>{selected.height.toFixed(1)} m</dd>
            <dt>Footprint</dt>
            <dd>
              {selected.width.toFixed(1)} × {selected.depth.toFixed(1)} m
            </dd>
            <dt>Position</dt>
            <dd>
              x {selected.x.toFixed(1)}, z {selected.z.toFixed(1)}
            </dd>
          </dl>
          <div className="route">
            <button type="button" className="route-button" onClick={() => findRoute(selected)}>
              대피 경로 찾기 (수위 {waterLevel.toFixed(1)} m)
            </button>
            {shelters.length === 0 && <p className="route-note">대피소 데이터가 없습니다. public/terrain/shelters.json을 확인하세요.</p>}
            {shelters.length > 0 && routeMissing && route === null && (
              <p className="route-note">도달 가능한 대피소를 찾지 못했습니다. 물에 잠기지 않은 도로가 끊겨 있을 수 있습니다.</p>
            )}
            {activeRoute && (
              <p className="route-note">
                {activeRoute.result.shelter.name} · 약 {Math.round(activeRoute.result.length).toLocaleString()} m
              </p>
            )}
          </div>
        </aside>
      )}
    </div>
  );
}
