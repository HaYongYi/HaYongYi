'use client';

import { useMemo, useRef } from 'react';
import type { Road } from '@/lib/types';
import {
  BUILT_MIN_COVERAGE,
  BUILT_RADIUS,
  FLAT_RADIUS,
  ROAD_NEAR,
  VIEW_INDICATORS,
  cellValue,
  indicatorHint,
  placeLabel,
  type GridBounds,
  type CellSetting,
  type ViewScope,
  type ViewCell,
  type ViewRanking,
} from '@/lib/view-grid';
import { compassName } from '@/lib/view-sector';
import { VIEWPOINTS } from '@/lib/viewpoints';
import {
  VIEW_BEST_COLOR,
  VIEW_EMPTY_COLOR,
  VIEW_RAMP,
  VIEW_WORST_COLOR,
  rampColor,
  type ViewGridResult,
  type ViewRankings,
} from '@/components/ViewGridPanel';

interface ViewGridCompareProps {
  result: ViewGridResult;
  /** One ranking per indicator, all over the same cells */
  rankings: ViewRankings;
  bounds: GridBounds;
  roads: Road[];
  /** Edge margin (m) left out of the rankings */
  margin: number;
  /** Which cells were ranked, and what surrounds each one (for the place names) */
  scope: ViewScope;
  settings: Map<ViewCell, CellSetting>;
  /** Width of the cone of vision (deg) the ridge view was read at */
  viewWidth: number;
  onPick: (cell: ViewCell) => void;
  onClose: () => void;
}

// The figure is one SVG drawn with attributes only, so the saved PNG matches the screen
const WIDTH = 1600;
const HEIGHT = 900;
const COLUMN = 480;
const GAP = 40;
const MAP_TOP = 150;
const MAP_HEIGHT = 440;
const FONT = "'Malgun Gothic', 'Apple SD Gothic Neo', 'Noto Sans KR', sans-serif";
const INK = '#1f2933';
const MUTED = '#5d6b7a';
const EXPORT_SCALE = 2;
const LABEL_SIZE = 11;
/** Height of one list row, with the place name under the value, and the longest place name shown. */
const LIST_PITCH = 36;
const PLACE_CHARS = 19;
const BADGE_RADIUS = 10;

/** The three indicators side by side: a map, its scale, and the best and worst places of each. */
export default function ViewGridCompare({
  result,
  rankings,
  bounds,
  roads,
  margin,
  scope,
  settings,
  viewWidth,
  onPick,
  onClose,
}: ViewGridCompareProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const { plan, cells } = result;

  // Model metres to figure pixels, the same for every column
  const spanX = bounds.maxX - bounds.minX;
  const spanZ = bounds.maxZ - bounds.minZ;
  const scale = Math.min(COLUMN / spanX, MAP_HEIGHT / spanZ);
  const mapWidth = spanX * scale;
  const mapHeight = spanZ * scale;
  const offsetX = (COLUMN - mapWidth) / 2;
  const offsetY = (MAP_HEIGHT - mapHeight) / 2;
  const px = (x: number) => offsetX + (x - bounds.minX) * scale;
  const pz = (z: number) => offsetY + (z - bounds.minZ) * scale;

  const roadPath = useMemo(
    () =>
      roads
        .filter((road) => road.points.length >= 2)
        .map((road) => road.points.map(([x, z], i) => `${i === 0 ? 'M' : 'L'}${px(x).toFixed(1)} ${pz(z).toFixed(1)}`).join(''))
        .join(''),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [roads, bounds],
  );
  const landmarks = VIEWPOINTS.filter(
    (v) => v.x > bounds.minX && v.x < bounds.maxX && v.z > bounds.minZ && v.z < bounds.maxZ,
  );
  const side = plan.cellSize * scale;

  // Place names go where they cover neither a numbered badge nor each other: right of the
  // dot first, then left, above, below
  const placeLabels = (ranking: ViewRanking) => {
    const badges = [...ranking.best, ...ranking.worst]
      .filter((cell) => cell.point)
      .map((cell) => [px((cell.point as [number, number])[0]), pz((cell.point as [number, number])[1])]);
    const taken: { x: number; y: number; w: number; h: number }[] = [];
    return landmarks.map((v) => {
      const cx = px(v.x);
      const cy = pz(v.z);
      const w = v.name.length * LABEL_SIZE + 4;
      const h = LABEL_SIZE + 3;
      const options: { x: number; y: number; tx: number; ty: number; anchor: 'start' | 'end' | 'middle' }[] = [
        { x: cx + 6, y: cy - h / 2, tx: cx + 7, ty: cy + 4, anchor: 'start' },
        { x: cx - 6 - w, y: cy - h / 2, tx: cx - 7, ty: cy + 4, anchor: 'end' },
        { x: cx - w / 2, y: cy - 6 - h, tx: cx, ty: cy - 8, anchor: 'middle' },
        { x: cx - w / 2, y: cy + 6, tx: cx, ty: cy + 6 + LABEL_SIZE, anchor: 'middle' },
      ];
      const clear = (o: (typeof options)[number]) =>
        o.x >= offsetX &&
        o.x + w <= offsetX + mapWidth &&
        !badges.some(
          ([bx, by]) =>
            bx > o.x - BADGE_RADIUS && bx < o.x + w + BADGE_RADIUS && by > o.y - BADGE_RADIUS && by < o.y + h + BADGE_RADIUS,
        ) &&
        !taken.some((t) => o.x < t.x + t.w && o.x + w > t.x && o.y < t.y + t.h && o.y + h > t.y);
      const choice = options.find(clear) ?? options[0];
      taken.push({ x: choice.x, y: choice.y, w, h });
      return { key: v.key, name: v.name, cx, cy, tx: choice.tx, ty: choice.ty, anchor: choice.anchor };
    });
  };
  const ranked = rankings.ridgeView.ranked.length;

  const savePng = () => {
    const svg = svgRef.current;
    if (!svg) return;
    const source = new XMLSerializer().serializeToString(svg);
    const url = URL.createObjectURL(new Blob([source], { type: 'image/svg+xml;charset=utf-8' }));
    const image = new Image();
    image.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = WIDTH * EXPORT_SCALE;
      canvas.height = HEIGHT * EXPORT_SCALE;
      canvas.getContext('2d')?.drawImage(image, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      canvas.toBlob((blob) => {
        if (!blob) return;
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `view-grid-${plan.cellSize}m-eye${result.eyeHeight}${
          result.heightCap ? `-cap${result.heightCap}` : ''
        }-${result.finishedAt.slice(0, 10)}.png`;
        a.click();
        URL.revokeObjectURL(a.href);
      }, 'image/png');
    };
    image.src = url;
  };

  const column = (indicator: (typeof VIEW_INDICATORS)[number], index: number) => {
    const ranking = rankings[indicator.key];
    const digits = indicator.key === 'ridgeView' ? 2 : 0;
    const format = (value: number) => `${value.toFixed(digits)}${indicator.unit}`;
    const gradient = `view-ramp-${indicator.key}`;
    const listTop = MAP_TOP + MAP_HEIGHT + 86;

    const where = (cell: ViewCell) => {
      if (cell.direction === null) return '능선 없음';
      if (cell.ridgeView === 0) return '보이는 능선 없음';
      const names = cell.targets.length > 0 ? ` ${cell.targets.slice(0, 2).join('·')}` : '';
      return `${compassName(cell.direction)} ${cell.direction.toFixed(0)}°${names}`;
    };
    // Where the place is: its road and nearest named building, cut to fit half a column
    const place = (cell: ViewCell) => {
      const label = placeLabel(settings.get(cell));
      return label.length > PLACE_CHARS ? `${label.slice(0, PLACE_CHARS - 1)}…` : label;
    };
    const list = (title: string, items: ViewCell[], fill: string, x: number) => (
      <g transform={`translate(${x} ${listTop})`}>
        <text fontSize={14} fontWeight={700} fill={INK}>
          {title}
        </text>
        {items.map((cell, i) => (
          <g
            key={`${cell.col}-${cell.row}`}
            transform={`translate(0 ${24 + i * LIST_PITCH})`}
            onClick={() => onPick(cell)}
            style={{ cursor: 'pointer' }}
          >
            <circle cx={9} cy={-5} r={9} fill={fill} />
            <text x={9} y={-1} fontSize={11} fontWeight={700} fill="#ffffff" textAnchor="middle">
              {i + 1}
            </text>
            <text x={74} y={0} fontSize={13} fontWeight={700} fill={INK} textAnchor="end">
              {format(cellValue(cell, indicator.key) ?? 0)}
            </text>
            <text x={84} y={0} fontSize={12} fill={MUTED}>
              {where(cell)}
            </text>
            <text x={24} y={15} fontSize={11} fill={INK}>
              {place(cell)}
            </text>
          </g>
        ))}
        {items.length === 0 && (
          <text y={24} fontSize={12} fill={MUTED}>
            해당 없음
          </text>
        )}
      </g>
    );
    const badge = (cell: ViewCell, rank: number, fill: string) => {
      if (!cell.point) return null;
      return (
        <g
          key={`${fill}-${rank}`}
          transform={`translate(${px(cell.point[0])} ${pz(cell.point[1])})`}
          onClick={() => onPick(cell)}
          style={{ cursor: 'pointer' }}
        >
          <circle r={BADGE_RADIUS} fill={fill} stroke="#ffffff" strokeWidth={2} />
          <text y={4} fontSize={12} fontWeight={700} fill="#ffffff" textAnchor="middle">
            {rank}
          </text>
        </g>
      );
    };

    return (
      <g key={indicator.key} transform={`translate(${GAP + index * (COLUMN + GAP)} 0)`}>
        <text y={104} fontSize={20} fontWeight={700} fill={INK}>
          {indicator.label}
        </text>
        <text y={128} fontSize={12} fill={MUTED}>
          {indicatorHint(indicator.key, viewWidth)}
        </text>
        <g transform={`translate(0 ${MAP_TOP})`}>
          <rect x={offsetX} y={offsetY} width={mapWidth} height={mapHeight} fill="#eef1f4" />
          {cells.map((cell) => {
            if (!cell.point || ranking.excluded.has(cell)) return null;
            const value = cellValue(cell, indicator.key);
            const fill =
              value === null
                ? VIEW_EMPTY_COLOR
                : rampColor(ranking.max > ranking.min ? (value - ranking.min) / (ranking.max - ranking.min) : 1);
            return (
              <rect
                key={`${cell.col}-${cell.row}`}
                x={px(cell.cx - plan.cellSize / 2)}
                y={pz(cell.cz - plan.cellSize / 2)}
                width={side}
                height={side}
                fill={fill}
              />
            );
          })}
          <path d={roadPath} fill="none" stroke="#1f2933" strokeOpacity={0.3} strokeWidth={0.6} />
          <rect x={offsetX} y={offsetY} width={mapWidth} height={mapHeight} fill="none" stroke="#9aa7b6" strokeWidth={1} />
          {ranking.worst.map((cell, i) => badge(cell, i + 1, VIEW_WORST_COLOR))}
          {ranking.best.map((cell, i) => badge(cell, i + 1, VIEW_BEST_COLOR))}
          {placeLabels(ranking).map((label) => (
            <g key={label.key}>
              <circle cx={label.cx} cy={label.cy} r={3} fill="#ffffff" stroke={INK} strokeWidth={1.2} />
              {/* A white copy underneath keeps the name readable over any cell colour */}
              <text
                x={label.tx}
                y={label.ty}
                fontSize={LABEL_SIZE}
                fill="#ffffff"
                stroke="#ffffff"
                strokeWidth={3}
                strokeLinejoin="round"
                textAnchor={label.anchor}
              >
                {label.name}
              </text>
              <text x={label.tx} y={label.ty} fontSize={LABEL_SIZE} fill={INK} textAnchor={label.anchor}>
                {label.name}
              </text>
            </g>
          ))}
          <text x={offsetX + mapWidth - 8} y={offsetY + 18} fontSize={12} fontWeight={700} fill={INK} textAnchor="end">
            N ↑
          </text>
        </g>
        <g transform={`translate(0 ${MAP_TOP + MAP_HEIGHT + 22})`}>
          <defs>
            <linearGradient id={gradient} x1="0" x2="1" y1="0" y2="0">
              {VIEW_RAMP.map((hex, i) => (
                <stop key={hex} offset={i / (VIEW_RAMP.length - 1)} stopColor={hex} />
              ))}
            </linearGradient>
          </defs>
          <text y={10} fontSize={12} fill={INK}>
            {format(ranking.min)}
          </text>
          <rect x={60} y={0} width={180} height={12} rx={3} fill={`url(#${gradient})`} />
          <text x={248} y={10} fontSize={12} fill={INK}>
            {format(ranking.max)}
          </text>
          <text x={COLUMN} y={10} fontSize={12} fill={MUTED} textAnchor="end">
            평균 {format(ranking.mean)} · {ranking.ranked.length.toLocaleString()}칸
          </text>
        </g>
        {list('조망이 좋은 곳', ranking.best, VIEW_BEST_COLOR, 0)}
        {list('조망이 나쁜 곳', ranking.worst, VIEW_WORST_COLOR, COLUMN / 2 + 10)}
      </g>
    );
  };

  return (
    <section className="view-grid-compare" aria-label="조망 격자 지표별 결과">
      <header>
        <h2>조망 격자 — 지표별 결과</h2>
        <button type="button" onClick={savePng}>
          PNG 저장
        </button>
        <button type="button" onClick={onClose} aria-label="닫기" className="close">
          ×
        </button>
      </header>
      <div className="view-grid-compare-scroll">
        <svg
          ref={svgRef}
          xmlns="http://www.w3.org/2000/svg"
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          width={WIDTH}
          height={HEIGHT}
          fontFamily={FONT}
        >
          <rect width={WIDTH} height={HEIGHT} fill="#ffffff" />
          <text x={GAP} y={46} fontSize={26} fontWeight={700} fill={INK}>
            조망 격자 분석: 지표별 좋은 곳과 나쁜 곳
          </text>
          <text x={GAP} y={70} fontSize={13} fill={MUTED}>
            격자 {plan.cellSize} m · 눈높이 {result.eyeHeight} m
            {result.heightCap ? ` · 높이 상한 ${result.heightCap} m 가정` : ''} · 시야 {viewWidth}° · 가장자리 {margin} m 제외
            {scope.maxRelief !== null && ` · 반경 ${FLAT_RADIUS} m 기복 ${scope.maxRelief} m 이하`}
            {scope.builtOnly &&
              ` · 시가지만(반경 ${BUILT_RADIUS} m 건폐율 ${Math.round(BUILT_MIN_COVERAGE * 100)}% 이상, 또는 평지의 도로 ${ROAD_NEAR} m 이내)`}{' '}
            · 순위 대상{' '}
            {ranked.toLocaleString()}칸 (전체 {cells.length.toLocaleString()}칸)
          </text>
          {VIEW_INDICATORS.map(column)}
          <text x={GAP} y={HEIGHT - 22} fontSize={12} fill={MUTED}>
            칸의 값은 칸 안의 한 지점(건물 밖)에서 잰 값이다. 목록은 서로 300 m 이상(최소 3칸) 떨어진 곳만 싣는다. 색 척도는 지표마다
            따로 맞췄다(어두울수록 나쁨, 밝을수록 좋음). 회색 칸은 능선이 보이지 않아 값이 없는 곳이다.
          </text>
        </svg>
      </div>
    </section>
  );
}
