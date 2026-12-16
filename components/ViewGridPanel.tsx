'use client';

import { useEffect, useState } from 'react';
import { metersToLonLat } from '@/lib/geo';
import {
  BUILT_MIN_COVERAGE,
  BUILT_RADIUS,
  FLAT_MAX_RELIEF,
  FLAT_RADIUS,
  ROAD_NEAR,
  BLOCKER_DISTANCE_EDGES,
  BLOCKER_HEIGHT_EDGES,
  RELIEF_LIMITS,
  VIEW_INDICATORS,
  barScale,
  indicatorHint,
  placeLabel,
  shareUpTo,
  summarizeBlockers,
  summarizeLoss,
  cellValue,
  type CellSetting,
  type ExcludeReason,
  type GridPlan,
  type ViewScope,
  type ViewCell,
  type ViewIndicator,
  type ViewRanking,
  type ViewZone,
} from '@/lib/view-grid';
import { BLOCKER_NEAR, BLOCKER_TALL } from '@/lib/skyline';
import { VIEW_WIDTHS, compassName } from '@/lib/view-sector';

/** Colour ramp of the grid cells, worst to best. Dark is a poor view, bright a good one. */
export const VIEW_RAMP = ['#440154', '#3b528b', '#21918c', '#5ec962', '#fde725'];
/** Cells with a standing point but no value for the indicator (no ridge in sight). */
export const VIEW_EMPTY_COLOR = '#9aa0a6';
export const VIEW_BEST_COLOR = '#1d4ed8';
export const VIEW_WORST_COLOR = '#c1121f';

/** Colour of the ramp at t, from 0 (worst) to 1 (best), as a CSS hex string. */
export function rampColor(t: number): string {
  const position = Math.min(Math.max(t, 0), 1) * (VIEW_RAMP.length - 1);
  const i = Math.min(Math.floor(position), VIEW_RAMP.length - 2);
  const channel = (hex: string, at: number) => parseInt(hex.slice(at, at + 2), 16);
  return `#${[1, 3, 5]
    .map((at) => {
      const from = channel(VIEW_RAMP[i], at);
      const to = channel(VIEW_RAMP[i + 1], at);
      return Math.round(from + (to - from) * (position - i))
        .toString(16)
        .padStart(2, '0');
    })
    .join('')}`;
}

/** Above this many cells a run takes minutes rather than seconds, and the panel says so. */
const LONG_RUN_CELLS = 5000;
const MIN_EYE_HEIGHT = 0.5;
const MAX_EYE_HEIGHT = 500;

export interface ViewGridResult {
  plan: GridPlan;
  cells: ViewCell[];
  /** Eye height (m) the cells were measured at */
  eyeHeight: number;
  /** Ceiling (m) put on every building height for this run; null or absent for the real heights */
  heightCap?: number | null;
  /** When the run finished, as an ISO timestamp */
  finishedAt: string;
}

/** One ranking per indicator, all over the same cells. */
export type ViewRankings = Record<ViewIndicator, ViewRanking>;

/** How the cells are drawn: tiles on the ground, or a bar chart floating above the roofs. */
export type ViewGridDisplay = 'ground' | 'bars';

export interface ViewGridProgress {
  done: number;
  total: number;
  /** Estimated seconds left; null until the first cells are in */
  secondsLeft: number | null;
}

interface ViewGridPanelProps {
  /** Extent of the analysed area (m) */
  width: number;
  height: number;
  /** Cell sizes on offer with the number of cells each gives */
  sizes: { size: number; cells: number }[];
  cellSize: number;
  /** Edge margins (m) on offer, and the one in use; cells inside the margin are never ranked */
  margins: number[];
  margin: number;
  /** Which cells are ranked, and what surrounds each one (for the CSV) */
  scope: ViewScope;
  onScope: (scope: ViewScope) => void;
  settings: Map<ViewCell, CellSetting>;
  eyeHeight: number;
  indicator: ViewIndicator;
  display: ViewGridDisplay;
  onDisplay: (display: ViewGridDisplay) => void;
  /** Step counts on offer for the bar chart, and the one in use */
  stepChoices: number[];
  steps: number;
  onSteps: (steps: number) => void;
  /** Share of the ranked cells outlined as zones (null hides them), the shares on offer, and the zones found */
  zoneShare: number | null;
  zoneShares: number[];
  onZoneShare: (share: number | null) => void;
  /** The zones drawn on the map, and how many were found in all */
  zones: { threshold: number; zones: { zone: ViewZone; rank: number; name: string }[]; total: number } | null;
  /** Whether buildings fade while the grid is shown */
  fade: boolean;
  onFade: (on: boolean) => void;
  progress: ViewGridProgress | null;
  result: ViewGridResult | null;
  rankings: ViewRankings | null;
  /** Width of the cone of vision (deg) the ridge view is read at, and the widths on offer */
  viewWidth: number;
  viewWidths: number[];
  onViewWidth: (width: number) => void;
  /** Whether a finished run saves its CSV by itself */
  autoSave: boolean;
  onAutoSave: (on: boolean) => void;
  /** Height ceiling (m) for the next run, null for the real heights, and the ceilings on offer */
  heightCap: number | null;
  heightCaps: number[];
  onHeightCap: (cap: number | null) => void;
  onCellSize: (size: number) => void;
  onMargin: (margin: number) => void;
  onEyeHeight: (height: number) => void;
  onIndicator: (indicator: ViewIndicator) => void;
  onRun: () => void;
  onStop: () => void;
  /** Opens the three indicators side by side */
  onCompare: () => void;
  onPick: (cell: ViewCell) => void;
  onClose: () => void;
}

const km = (meters: number) => (meters / 1000).toFixed(1);

const classLabels = (edges: number[]) => [...edges.map((edge) => `${edge} m 이하`), `${edges[edges.length - 1]} m 초과`];
const BLOCKER_COLUMNS = [
  '능선 방위(°)',
  '가려진 능선 방위(°)',
  '가림 건물 거리 중앙값(m)',
  '가림 건물 높이 중앙값(m)',
  `${BLOCKER_NEAR} m 안 건물만 가린 방위(°)`,
  `${BLOCKER_TALL} m 이상 건물도 가린 방위(°)`,
  ...classLabels(BLOCKER_DISTANCE_EDGES).map((label) => `가림 거리 ${label}(°)`),
  ...classLabels(BLOCKER_HEIGHT_EDGES).map((label) => `가림 높이 ${label}(°)`),
];
function blockerValues(cell: ViewCell): (string | number)[] {
  const b = cell.blockers;
  if (!b) return BLOCKER_COLUMNS.map(() => '');
  return [
    b.ridgeBins,
    b.blocked,
    b.distance === null ? '' : b.distance.toFixed(0),
    b.height === null ? '' : b.height.toFixed(0),
    b.nearOnly,
    b.tall,
    ...b.byDistance,
    ...b.byHeight,
  ];
}
const percent = (share: number) => `${(share * 100).toFixed(0)}%`;
const range = (bounds: [number, number | null] | null) =>
  bounds === null ? '-' : bounds[1] === null ? `${bounds[0]} m 초과` : `${bounds[0]}–${bounds[1]} m`;

const EXCLUDE_LABELS: Record<ExcludeReason, string> = {
  edge: '가장자리 제외',
  slope: '산자락 제외',
  open: '빈 땅·산지 제외',
};

/** One row per cell with every measure, and the cell's rank under each indicator. */
function toCsv(
  result: ViewGridResult,
  rankings: ViewRankings | null,
  settings: Map<ViewCell, CellSetting>,
  viewWidth: number,
): string {
  const ranks = VIEW_INDICATORS.map(
    (i) => new Map(rankings?.[i.key].ranked.map((cell, index) => [cell, index + 1])),
  );
  const excluded = rankings?.ridgeView.excluded;
  const header = [
    '열',
    '행',
    '경도',
    '위도',
    'x(m)',
    'z(m)',
    '눈높이(m)',
    '시야 폭(°)',
    '높이 상한(m)',
    '최적 방향 능선 조망(°)',
    '최적 방향(°)',
    '방위',
    '조망 대상',
    '방향 내 능선 가시율(%)',
    '능선 가시율 360°(%)',
    '하늘 개방도(%)',
    '돌파 건물(동)',
    `지형 기복 ${FLAT_RADIUS} m(m)`,
    `주변 건폐율 ${BUILT_RADIUS} m(%)`,
    '도로까지 거리(m)',
    '가까운 도로',
    '가까운 건물',
    // Every cone width side by side, for checking how much the results depend on it
    ...VIEW_WIDTHS.flatMap((w) => [
      `능선 조망 시야 ${w}°(°)`,
      `최적 방향 시야 ${w}°(°)`,
      `잠재 능선 조망 시야 ${w}°(°)`,
    ]),
    // What hides the ridge: counts are directions (1° each) among those that have a ridge
    ...BLOCKER_COLUMNS,
    ...VIEW_INDICATORS.map((i) => `순위: ${i.label}`),
    '비고',
  ];
  const lines = result.cells.map((cell) => {
    const [x, z] = cell.point ?? [cell.cx, cell.cz];
    const [lon, lat] = metersToLonLat(x, z);
    const place = [cell.col + 1, cell.row + 1, lon.toFixed(6), lat.toFixed(6), x.toFixed(1), z.toFixed(1)];
    const reason = excluded?.get(cell);
    const setting = settings.get(cell);
    const note = [
      reason ? EXCLUDE_LABELS[reason] : '',
      cell.point && cell.ridgeVisibility === null ? '능선 없음' : '',
    ]
      .filter(Boolean)
      .join(' · ');
    const values = cell.point
      ? [
          result.eyeHeight,
          viewWidth,
          result.heightCap ?? '',
          cell.ridgeView.toFixed(2),
          cell.direction === null ? '' : cell.direction.toFixed(0),
          cell.direction === null ? '' : compassName(cell.direction),
          cell.targets.join('·'),
          cell.direction === null ? '' : (cell.preservation * 100).toFixed(0),
          cell.ridgeVisibility === null ? '' : (cell.ridgeVisibility * 100).toFixed(0),
          (cell.skyOpenness * 100).toFixed(0),
          cell.intrudingCount,
          setting ? setting.relief.toFixed(0) : '',
          setting ? (setting.coverage * 100).toFixed(0) : '',
          setting && Number.isFinite(setting.road) ? setting.road.toFixed(0) : '',
          setting?.roadName ?? '',
          setting?.landmark ?? '',
          ...VIEW_WIDTHS.flatMap((w) => {
            const at = cell.widths?.[w];
            if (!at) return ['', '', ''];
            return [at[0].toFixed(2), at[1] === null ? '' : at[1].toFixed(0), at[3] === undefined ? '' : at[3].toFixed(2)];
          }),
          ...blockerValues(cell),
          ...ranks.map((rank) => rank.get(cell) ?? ''),
          note,
        ]
      : [
          result.eyeHeight,
          viewWidth,
          result.heightCap ?? '',
          ...Array(13 + VIEW_WIDTHS.length * 3 + BLOCKER_COLUMNS.length).fill(''),
          ...ranks.map(() => ''),
          '건물로 덮임',
        ];
    return [...place, ...values].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',');
  });
  return [header.join(','), ...lines].join('\n');
}

/** Saves every cell of a result as a CSV file. */
export function downloadGridCsv(
  result: ViewGridResult,
  rankings: ViewRankings | null,
  settings: Map<ViewCell, CellSetting>,
  viewWidth: number,
) {
  // BOM so Excel on Windows reads the Korean headers as UTF-8
  const blob = new Blob(['\ufeff', toCsv(result, rankings, settings, viewWidth)], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `view-grid-${result.plan.cellSize}m-eye${result.eyeHeight}${
    result.heightCap ? `-cap${result.heightCap}` : ''
  }-${result.finishedAt.slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

/** Runs the skyline analysis over a grid and lists the cells with the best and worst views. */
export default function ViewGridPanel({
  width,
  height,
  sizes,
  cellSize,
  margins,
  margin,
  scope,
  onScope,
  settings,
  eyeHeight,
  indicator,
  display,
  onDisplay,
  stepChoices,
  steps,
  onSteps,
  zoneShare,
  zoneShares,
  onZoneShare,
  zones,
  fade,
  onFade,
  progress,
  result,
  rankings,
  viewWidth,
  viewWidths,
  onViewWidth,
  autoSave,
  onAutoSave,
  heightCap,
  heightCaps,
  onHeightCap,
  onCellSize,
  onMargin,
  onEyeHeight,
  onIndicator,
  onRun,
  onStop,
  onCompare,
  onPick,
  onClose,
}: ViewGridPanelProps) {
  // Draft text of the eye height, so the field can be empty or half-typed while editing
  const [heightText, setHeightText] = useState(String(eyeHeight));
  useEffect(() => {
    setHeightText(String(eyeHeight));
  }, [eyeHeight]);
  const changeHeight = (text: string) => {
    setHeightText(text);
    const value = Number(text);
    if (text.trim() !== '' && Number.isFinite(value) && value >= MIN_EYE_HEIGHT && value <= MAX_EYE_HEIGHT) {
      onEyeHeight(value);
    }
  };

  const ranking = rankings ? rankings[indicator] : null;
  // What one block of the bar chart is worth, in the indicator's unit
  const blockStep = barScale(indicator, ranking?.max ?? 0, steps).step;
  const blockLabel = `${Number(blockStep.toFixed(2))}${VIEW_INDICATORS.find((i) => i.key === indicator)?.unit ?? ''}`;
  const meta = VIEW_INDICATORS.find((i) => i.key === indicator) ?? VIEW_INDICATORS[0];
  const digits = indicator === 'ridgeView' ? 2 : 0;
  const format = (value: number) => `${value.toFixed(digits)}${meta.unit}`;
  const running = progress !== null;
  const cellCount = sizes.find((s) => s.size === cellSize)?.cells ?? 0;
  const standing = result && ranking ? result.cells.filter((c) => c.point && !ranking.excluded.has(c)).length : 0;
  const reasons = ranking ? [...ranking.excluded.values()] : [];
  const edgeCount = reasons.filter((r) => r === 'edge').length;
  const slopeCount = reasons.filter((r) => r === 'slope').length;
  const openCount = reasons.filter((r) => r === 'open').length;
  // The buildings that hide the ridge, added up over the cells being compared
  const blockers = ranking ? summarizeBlockers(ranking.ranked) : null;
  const loss = ranking ? summarizeLoss(ranking.ranked) : null;
  const stale =
    result !== null &&
    (result.eyeHeight !== eyeHeight || result.plan.cellSize !== cellSize || (result.heightCap ?? null) !== heightCap);

  const row = (cell: ViewCell, i: number, kind: 'best' | 'worst') => (
    <li key={`${cell.col}-${cell.row}`}>
      <button type="button" onClick={() => onPick(cell)} title="클릭하면 이 지점의 스카이라인을 분석합니다">
        <span className={`view-grid-rank ${kind}`}>{i + 1}</span>
        <span className="view-grid-value">{format(cellValue(cell, indicator) ?? 0)}</span>
        <span className="view-grid-where">
          {placeLabel(settings.get(cell)) && <b className="view-grid-place">{placeLabel(settings.get(cell))}</b>}
          {cell.direction === null
            ? '능선 없음'
            : cell.ridgeView === 0
              ? '보이는 능선 없음'
              : `${compassName(cell.direction)} ${cell.direction.toFixed(0)}°${
                  cell.targets.length > 0 ? ` · ${cell.targets.join('·')}` : ''
                }`}
          {indicator !== 'skyOpenness' && ` · 하늘 ${(cell.skyOpenness * 100).toFixed(0)}%`}
        </span>
      </button>
    </li>
  );

  return (
    <aside className="view-grid-panel" aria-label="조망 격자 분석">
      <header>
        <h2>조망 격자 분석</h2>
        <button type="button" className="close" onClick={onClose} aria-label="닫기">
          ×
        </button>
      </header>
      <p className="view-grid-sub">
        영역 {km(width)} × {km(height)} km를 격자로 나눠, 칸마다 한 지점에서 본 스카이라인을 계산합니다.
      </p>

      <div className="view-grid-field">
        <span>격자 크기</span>
        <div className="view-grid-choices">
          {sizes.map((s) => (
            <button
              key={s.size}
              type="button"
              className={s.size === cellSize ? 'active' : undefined}
              aria-pressed={s.size === cellSize}
              disabled={running}
              onClick={() => onCellSize(s.size)}
            >
              {s.size} m
            </button>
          ))}
        </div>
      </div>
      <div className="view-grid-field">
        <label htmlFor="view-grid-eye">눈높이</label>
        <div className="view-grid-choices">
          <input
            id="view-grid-eye"
            type="number"
            min={MIN_EYE_HEIGHT}
            max={MAX_EYE_HEIGHT}
            step={0.1}
            value={heightText}
            disabled={running}
            onChange={(event) => changeHeight(event.target.value)}
            onBlur={() => setHeightText(String(eyeHeight))}
          />
          <span>m</span>
        </div>
      </div>

      <div className="view-grid-field">
        <span>높이 상한</span>
        <div className="view-grid-choices">
          {[null, ...heightCaps].map((cap) => (
            <button
              key={String(cap)}
              type="button"
              className={cap === heightCap ? 'active' : undefined}
              aria-pressed={cap === heightCap}
              disabled={running}
              onClick={() => onHeightCap(cap)}
              title="모든 건물을 이 높이로 잘랐다고 가정하고 계산합니다"
            >
              {cap === null ? '실제' : `${cap} m`}
            </button>
          ))}
        </div>
      </div>

      <label className="view-grid-check">
        <input type="checkbox" checked={autoSave} onChange={(event) => onAutoSave(event.target.checked)} />
        끝나면 CSV 자동 저장
      </label>

      {running ? (
        <div className="view-grid-run">
          <progress value={progress.done} max={progress.total} />
          <span>
            {progress.done.toLocaleString()} / {progress.total.toLocaleString()} 칸
            {progress.secondsLeft !== null && ` · 약 ${Math.max(1, Math.ceil(progress.secondsLeft))}초 남음`}
          </span>
          <button type="button" onClick={onStop}>
            중지
          </button>
        </div>
      ) : (
        <div className="view-grid-run">
          <button type="button" className="primary" onClick={onRun}>
            {result ? '다시 분석' : '분석 실행'}
          </button>
          <span>
            {cellCount.toLocaleString()} 칸{cellCount > LONG_RUN_CELLS && ' · 몇 분 걸릴 수 있습니다'}
          </span>
        </div>
      )}

      {result && ranking && (
        <>
          {stale && !running && (
            <p className="view-grid-note warn">
              아래 결과는 {result.plan.cellSize} m 격자 · 눈높이 {result.eyeHeight} m
              {result.heightCap ? ` · 높이 상한 ${result.heightCap} m` : ' · 실제 높이'} 기준입니다. 바꾼 설정으로 보려면 다시
              분석하세요.
            </p>
          )}
          <div className="view-grid-field">
            <label htmlFor="view-grid-indicator">지표</label>
            <select
              id="view-grid-indicator"
              value={indicator}
              onChange={(event) => onIndicator(event.target.value as ViewIndicator)}
            >
              {VIEW_INDICATORS.map((i) => (
                <option key={i.key} value={i.key}>
                  {i.label}
                </option>
              ))}
            </select>
          </div>
          <p className="view-grid-note">{indicatorHint(indicator, viewWidth)}</p>
          <div className="view-grid-field">
            <span>시야 폭</span>
            <div className="view-grid-choices">
              {viewWidths.map((w) => (
                <button
                  key={w}
                  type="button"
                  className={w === viewWidth ? 'active' : undefined}
                  aria-pressed={w === viewWidth}
                  onClick={() => onViewWidth(w)}
                >
                  {w}°
                </button>
              ))}
            </div>
          </div>
          <p className="view-grid-note">
            능선 조망을 읽는 시야의 폭입니다. 60°는 원근법의 관용값이라, 40°와 90°로 바꿔 결과가 유지되는지 볼 수
            있습니다. 다시 분석할 필요는 없고, CSV에는 세 폭의 값이 모두 들어갑니다.
          </p>
          <div className="view-grid-field">
            <span>표시</span>
            <div className="view-grid-choices">
              <button
                type="button"
                className={display === 'bars' ? 'active' : undefined}
                aria-pressed={display === 'bars'}
                onClick={() => onDisplay('bars')}
              >
                3D 막대
              </button>
              <button
                type="button"
                className={display === 'ground' ? 'active' : undefined}
                aria-pressed={display === 'ground'}
                onClick={() => onDisplay('ground')}
              >
                바닥
              </button>
            </div>
          </div>
          {display === 'bars' && (
            <div className="view-grid-field">
              <span>단계</span>
              <div className="view-grid-choices">
                {stepChoices.map((count) => (
                  <button
                    key={count}
                    type="button"
                    className={count === steps ? 'active' : undefined}
                    aria-pressed={count === steps}
                    onClick={() => onSteps(count)}
                  >
                    {count}단계
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="view-grid-field">
            <span>권역</span>
            <div className="view-grid-choices">
              <button type="button" className={zoneShare === null ? 'active' : undefined} aria-pressed={zoneShare === null} onClick={() => onZoneShare(null)}>
                끔
              </button>
              {zoneShares.map((share) => (
                <button
                  key={share}
                  type="button"
                  className={share === zoneShare ? 'active' : undefined}
                  aria-pressed={share === zoneShare}
                  onClick={() => onZoneShare(share)}
                >
                  상위 {Math.round(share * 100)}%
                </button>
              ))}
            </div>
          </div>
          <label className="view-grid-check">
            <input type="checkbox" checked={fade} onChange={(event) => onFade(event.target.checked)} />
            건물 흐리게
          </label>
          <p className="view-grid-note">
            {display === 'bars'
              ? `건물 위에 띄운 반투명 막대입니다. 블록 한 개가 ${blockLabel}이고, 값이 0이면 판만 남습니다. 막대를 누르면 그 칸의 스카이라인을 분석합니다.`
              : '지면에 칸마다 색을 칠합니다. 건물을 켜면 가려질 수 있습니다.'}
          </p>
          <div className="view-grid-ramp" aria-hidden="true">
            <span>{format(ranking.min)}</span>
            <i style={{ background: `linear-gradient(to right, ${VIEW_RAMP.join(', ')})` }} />
            <span>{format(ranking.max)}</span>
          </div>
          <div className="view-grid-run">
            <button type="button" className="primary" onClick={onCompare}>
              3개 지표 결과 보기
            </button>
          </div>
          {margins.length > 1 && (
            <div className="view-grid-field">
              <span>가장자리</span>
              <div className="view-grid-choices">
                {margins.map((m) => (
                  <button
                    key={m}
                    type="button"
                    className={m === margin ? 'active' : undefined}
                    aria-pressed={m === margin}
                    onClick={() => onMargin(m)}
                  >
                    {m} m 제외
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="view-grid-field">
            <span>대상</span>
            <div className="view-grid-choices">
              {[false, true].map((builtOnly) => (
                <button
                  key={String(builtOnly)}
                  type="button"
                  className={scope.builtOnly === builtOnly ? 'active' : undefined}
                  aria-pressed={scope.builtOnly === builtOnly}
                  onClick={() => onScope({ ...scope, builtOnly })}
                >
                  {builtOnly ? '시가지만' : '전체'}
                </button>
              ))}
            </div>
          </div>
          <div className="view-grid-field">
            <span>경사</span>
            <div className="view-grid-choices">
              {RELIEF_LIMITS.map((limit) => (
                <button
                  key={String(limit)}
                  type="button"
                  className={scope.maxRelief === limit ? 'active' : undefined}
                  aria-pressed={scope.maxRelief === limit}
                  onClick={() => onScope({ ...scope, maxRelief: limit })}
                >
                  {limit === null ? '제한 없음' : limit === FLAT_MAX_RELIEF ? `평지(${limit} m)` : `완경사(${limit} m)`}
                </button>
              ))}
            </div>
          </div>
          {(scope.builtOnly || scope.maxRelief !== null) && (
            <p className="view-grid-note">
              {scope.maxRelief !== null &&
                `반경 ${FLAT_RADIUS} m 안의 지형 기복이 ${scope.maxRelief} m 이하인 칸만 비교합니다(산자락 제외). `}
              {scope.builtOnly &&
                `시가지는 반경 ${BUILT_RADIUS} m 안 건폐율이 ${Math.round(BUILT_MIN_COVERAGE * 100)}% 이상이거나, 평지에서 도로 중심선 ${ROAD_NEAR} m 안에 있는 칸입니다(궁궐·공원 내부와 산지 제외). `}
              색과 막대도 이 범위에 맞춰집니다.
            </p>
          )}
          <p className="view-grid-note">
            전체 {result.cells.length.toLocaleString()}칸
            {edgeCount > 0 && ` · 가장자리 제외 ${edgeCount.toLocaleString()}칸`}
            {slopeCount > 0 && ` · 산자락 제외 ${slopeCount.toLocaleString()}칸`}
            {openCount > 0 && ` · 빈 땅·산지 제외 ${openCount.toLocaleString()}칸`} · 설 수 있는 곳{' '}
            {standing.toLocaleString()}칸 · 평균 {format(ranking.mean)}
          </p>
          <p className="view-grid-note">
            모델 밖에는 건물이 없어 가장자리 칸의 조망은 실제보다 좋게 나오므로 순위와 지도에서 뺍니다. 아래 목록은
            서로 300 m 이상(최소 3칸) 떨어진 곳만 싣습니다.
          </p>

          {ranking.ranked.length === 0 ? (
            <p className="view-grid-note">이 지표로 비교할 수 있는 칸이 없습니다.</p>
          ) : (
            <>
              <h3>조망이 좋은 곳</h3>
              <ol className="view-grid-list">{ranking.best.map((cell, i) => row(cell, i, 'best'))}</ol>
              {ranking.worst.length > 0 && (
                <>
                  <h3>조망이 나쁜 곳</h3>
                  <ol className="view-grid-list">{ranking.worst.map((cell, i) => row(cell, i, 'worst'))}</ol>
                </>
              )}
            </>
          )}
          {zones && (
            <>
              <h3>조망이 좋은 권역</h3>
              {zones.zones.length === 0 ? (
                <p className="view-grid-note">이 조건에서 권역으로 묶이는 칸이 없습니다.</p>
              ) : (
                <ol className="view-grid-list">
                  {zones.zones.map(({ zone, rank, name }) => (
                    <li key={`${zone.peak.col}-${zone.peak.row}`}>
                      <button type="button" onClick={() => onPick(zone.peak)} title="클릭하면 권역에서 값이 가장 높은 지점의 스카이라인을 분석합니다">
                        <span className="view-grid-rank zone">{String.fromCharCode(64 + rank)}</span>
                        <span className="view-grid-value">{format(zone.mean)}</span>
                        <span className="view-grid-where">
                          {name && <b className="view-grid-place">{name}</b>}
                          {(zone.area / 10000).toFixed(1)} ha · 최고 {format(zone.max)}
                        </span>
                      </button>
                    </li>
                  ))}
                </ol>
              )}
              <p className="view-grid-note">
                비교 중인 칸 가운데 값이 상위 {Math.round((zoneShare ?? 0) * 100)}%({format(zones.threshold)} 이상)이면서
                서로 붙어 있는 칸을 한 권역으로 묶었습니다(1 ha 미만 제외).
                {zones.total > zones.zones.length
                  ? ` 모두 ${zones.total}곳 가운데 값의 합이 큰 ${zones.zones.length}곳만 표시합니다.`
                  : ` 모두 ${zones.total}곳입니다.`}{' '}
                권역 밖의 칸은 흐리게 그립니다. 숫자는 권역 평균입니다.
              </p>
            </>
          )}
          {loss && (
            <>
              <h3>잠재 조망과 손실</h3>
              <ul className="view-grid-facts">
                <li>
                  건물이 없다면 평균 <b>{loss.potential.toFixed(2)}°</b>, 실제로는 평균 <b>{loss.actual.toFixed(2)}°</b>.
                </li>
                <li>
                  남은 조망은 <b>{percent(loss.retained)}</b>, 잃은 조망은 <b>{percent(1 - loss.retained)}</b>.
                </li>
              </ul>
              <p className="view-grid-note">
                잠재 조망은 같은 지점에서 건물을 모두 지웠을 때의 능선 조망입니다(시야 {viewWidth}°).
                {result.heightCap
                  ? ` 이 결과는 모든 건물을 ${result.heightCap} m로 잘랐다고 가정한 것입니다.`
                  : ' 높이 상한을 바꿔 돌리면 그 가정에서 얼마나 돌아오는지 볼 수 있습니다.'}
              </p>
            </>
          )}
          {blockers && blockers.blocked > 0 && (
            <>
              <h3>능선을 가리는 건물</h3>
              <ul className="view-grid-facts">
                <li>
                  능선이 있는 방위 가운데 <b>{percent(blockers.blocked / blockers.ridgeBins)}</b>가 건물에 가려 있다.
                </li>
                <li>
                  가리는 건물까지의 거리는 중앙값이 <b>{range(blockers.medianDistance)}</b> 구간에 있다. 50 m 안이{' '}
                  <b>{percent(shareUpTo(blockers.byDistance, BLOCKER_DISTANCE_EDGES, 50))}</b>, {BLOCKER_NEAR} m 안이{' '}
                  <b>{percent(shareUpTo(blockers.byDistance, BLOCKER_DISTANCE_EDGES, BLOCKER_NEAR))}</b>.
                </li>
                <li>
                  그 건물의 높이는 중앙값이 <b>{range(blockers.medianHeight)}</b> 구간에 있다. 12 m(4층) 이하가{' '}
                  <b>{percent(shareUpTo(blockers.byHeight, BLOCKER_HEIGHT_EDGES, 12))}</b>, {BLOCKER_TALL} m 미만이{' '}
                  <b>{percent(shareUpTo(blockers.byHeight, BLOCKER_HEIGHT_EDGES, BLOCKER_TALL))}</b>.
                </li>
                <li>
                  {BLOCKER_NEAR} m 안의 건물만 없으면 보일 방위가 <b>{percent(blockers.nearOnly / blockers.blocked)}</b>,{' '}
                  {BLOCKER_TALL} m 이상 건물도 가리는 방위가 <b>{percent(blockers.tall / blockers.blocked)}</b>.
                </li>
              </ul>
              <p className="view-grid-note">
                가려진 방위마다, 혼자서도 능선 위로 솟는 건물 가운데 가장 가까운 것을 "가리는 건물"로 셌습니다. 지금
                비교 중인 칸 {blockers.cells.toLocaleString()}개의 합계입니다.
              </p>
            </>
          )}
          <div className="view-grid-run">
            <button type="button" onClick={() => downloadGridCsv(result, rankings, settings, viewWidth)}>
              CSV 내보내기
            </button>
            <span>{new Date(result.finishedAt).toLocaleString('ko-KR', { dateStyle: 'short', timeStyle: 'short' })} 분석</span>
          </div>
        </>
      )}
    </aside>
  );
}
