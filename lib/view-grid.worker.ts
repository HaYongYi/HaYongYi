import type { ElevationGrid } from './elevation';
import type { Building } from './types';
import { analyzeCell, capHeights, planGrid, type GridBounds, type GridPlan, type ViewCell } from './view-grid';

/**
 * Runs the view grid off the main thread, so the page stays responsive and the run keeps
 * its speed while the tab is in the background. The run is stopped by terminating the worker.
 */

/** The fields of a building the analysis reads; footprints and colours stay behind. */
export type GridBuilding = Pick<Building, 'id' | 'x' | 'z' | 'width' | 'depth' | 'height' | 'underground'>;

export interface GridRequest {
  bounds: GridBounds;
  cellSize: number;
  eyeHeight: number;
  /** Ceiling (m) applied to every building height for this run; null for the real heights */
  heightCap: number | null;
  buildings: GridBuilding[];
  grid: ElevationGrid | null;
}

export type GridMessage =
  | { type: 'progress'; done: number; total: number }
  | { type: 'done'; plan: GridPlan; cells: ViewCell[] };

/** Progress is reported at most this often (ms). */
const REPORT_EVERY = 200;

addEventListener('message', (event: MessageEvent<GridRequest>) => {
  const { bounds, cellSize, eyeHeight, grid } = event.data;
  // The analysis only reads the fields sent over
  const buildings = capHeights(event.data.buildings as Building[], event.data.heightCap);
  const plan = planGrid(bounds, cellSize, buildings);
  const total = plan.points.length;
  const cells: ViewCell[] = [];
  const report = (message: GridMessage) => postMessage(message);
  let reported = performance.now();
  report({ type: 'progress', done: 0, total });
  for (let i = 0; i < total; i++) {
    cells.push(analyzeCell(plan, i, buildings, grid, eyeHeight));
    if (performance.now() - reported >= REPORT_EVERY) {
      reported = performance.now();
      report({ type: 'progress', done: cells.length, total });
    }
  }
  report({ type: 'done', plan, cells });
});
