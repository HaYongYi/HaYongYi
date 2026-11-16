'use client';

import { AZIMUTH_BINS, type SkylineResult } from '@/lib/skyline';
import { compassName, type HeightLimits, type ViewSector } from '@/lib/view-sector';

interface SkylinePanelProps {
  result: SkylineResult;
  /** Cone of vision the directional measures refer to; null when no ridge is in sight */
  sector: ViewSector | null;
  /** True while the cone follows the best remaining ridge view rather than a chosen azimuth */
  autoDirection: boolean;
  /** Mountains the cone looks towards */
  targets: string[];
  /** Height limits of the buildings in the cone, when that view is on */
  limits: HeightLimits | null;
  showLimits: boolean;
  onDirection: (azimuth: number | null) => void;
  onToggleLimits: (on: boolean) => void;
  onLook: () => void;
  buildingName: (id: string | null) => string;
  onClose: () => void;
}

const WIDTH = 720;
const HEIGHT = 150;
const PAD_LEFT = 28;
const PAD_BOTTOM = 18;
const PAD_TOP = 8;
const MIN_TOP_ANGLE = 20;

/** Unrolled 360° silhouette: terrain in green, buildings in gray, intrusions in red. */
export default function SkylinePanel({
  result,
  sector,
  autoDirection,
  targets,
  limits,
  showLimits,
  onDirection,
  onToggleLimits,
  onLook,
  buildingName,
  onClose,
}: SkylinePanelProps) {
  const { bins, metrics } = result;
  const plotW = WIDTH - PAD_LEFT - 4;
  const plotH = HEIGHT - PAD_TOP - PAD_BOTTOM;
  const maxAngle = Math.max(MIN_TOP_ANGLE, ...bins.map((b) => Math.max(b.terrain, b.building)));
  const x = (i: number) => PAD_LEFT + (i / AZIMUTH_BINS) * plotW;
  const y = (angle: number) => PAD_TOP + plotH - (Math.max(angle, 0) / maxAngle) * plotH;
  const baseline = y(0);

  const polygon = (pick: (i: number) => number) => {
    const points = bins.map((_, i) => `${x(i).toFixed(1)},${y(pick(i)).toFixed(1)}`);
    return `${x(0).toFixed(1)},${baseline} ${points.join(' ')} ${x(AZIMUTH_BINS).toFixed(1)},${baseline}`;
  };

  // Red strokes over directions where a building rises above the terrain line
  const intrusionSegments: string[] = [];
  let current: string[] = [];
  bins.forEach((b, i) => {
    if (b.building > b.terrain && b.buildingId) {
      current.push(`${x(i).toFixed(1)},${y(b.building).toFixed(1)}`);
    } else if (current.length > 0) {
      intrusionSegments.push(current.join(' '));
      current = [];
    }
  });
  if (current.length > 0) intrusionSegments.push(current.join(' '));

  const pct = (v: number) => `${(v * 100).toFixed(0)}%`;

  // The cone of vision as one or two bands on the unrolled view (two when it wraps past north)
  const sectorBands: [number, number][] = [];
  if (sector) {
    const end = sector.firstBin + sector.binCount;
    if (end <= AZIMUTH_BINS) sectorBands.push([sector.firstBin, end]);
    else sectorBands.push([sector.firstBin, AZIMUTH_BINS], [0, end - AZIMUTH_BINS]);
  }

  return (
    <section className="skyline-panel" aria-label="스카이라인 분석">
      <header>
        <h2>스카이라인 분석</h2>
        <span className="skyline-sub">
          시점 x {result.viewpoint[0].toFixed(0)}, z {result.viewpoint[1].toFixed(0)} · 눈높이 {result.eyeY.toFixed(1)} m
        </span>
        <button type="button" onClick={onClose} aria-label="닫기">
          ×
        </button>
      </header>
      <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} className="skyline-svg" role="img" aria-label="360도 실루엣">
        {sectorBands.map(([from, to]) => (
          <rect key={from} x={x(from)} y={PAD_TOP} width={x(to) - x(from)} height={plotH} className="skyline-sector" />
        ))}
        <polygon points={polygon((i) => bins[i].terrain)} className="skyline-terrain" />
        <polygon points={polygon((i) => bins[i].building)} className="skyline-buildings" />
        {intrusionSegments.map((points, i) => (
          <polyline key={i} points={points} className="skyline-intrusion" />
        ))}
        {[0, 90, 180, 270].map((deg, i) => (
          <g key={deg}>
            <line x1={x(deg)} x2={x(deg)} y1={PAD_TOP} y2={baseline} className="skyline-grid" />
            <text x={x(deg)} y={HEIGHT - 4} className="skyline-label" textAnchor="middle">
              {['N', 'E', 'S', 'W'][i]}
            </text>
          </g>
        ))}
        <text x={PAD_LEFT - 4} y={PAD_TOP + 10} className="skyline-label" textAnchor="end">
          {maxAngle.toFixed(0)}°
        </text>
        <text x={PAD_LEFT - 4} y={baseline} className="skyline-label" textAnchor="end">
          0°
        </text>
      </svg>
      <dl className="skyline-metrics">
        <dt>건물 스카이라인 비율</dt>
        <dd>{pct(metrics.buildingSkylineShare)}</dd>
        <dt>자연 조망 차폐</dt>
        <dd>{pct(metrics.naturalViewObstruction)}</dd>
        <dt>실루엣 봉우리</dt>
        <dd>{metrics.peaks}개</dd>
        <dt>실루엣 거칠기</dt>
        <dd>{metrics.roughness.toFixed(2)}°/bin</dd>
        <dt>하늘 개방도</dt>
        <dd>{pct(metrics.skyOpenness)}</dd>
        <dt>지배 건물</dt>
        <dd>
          {buildingName(metrics.dominantBuildingId)} ({metrics.dominantAngle.toFixed(1)}°)
        </dd>
        <dt>능선 돌파 구간</dt>
        <dd>
          {metrics.intrusionRuns}개 (단독 {metrics.solitaryRuns} · 군집 {metrics.clusteredRuns})
        </dd>
        <dt>가시 / 돌파 건물</dt>
        <dd>
          {metrics.visibleCount.toLocaleString()} / {metrics.intrudingCount.toLocaleString()}
        </dd>
      </dl>
      {sector ? (
        <div className="skyline-view">
          <div className="skyline-view-head">
            <h3>조망 방향 (시야 {sector.width}°)</h3>
            <input
              type="range"
              min={0}
              max={359}
              step={1}
              value={Math.round(sector.center) % 360}
              onChange={(e) => onDirection(Number(e.target.value))}
              aria-label="조망 방향 방위각"
            />
            <button type="button" className={autoDirection ? 'active' : undefined} onClick={() => onDirection(null)}>
              최적 방향
            </button>
            <button type="button" onClick={onLook}>
              이 방향으로 보기
            </button>
          </div>
          <dl className="skyline-metrics">
            <dt>방향</dt>
            <dd>
              {sector.center.toFixed(0)}° ({compassName(sector.center)}){autoDirection ? ' · 자동' : ''}
            </dd>
            <dt>조망 대상</dt>
            <dd>{targets.length > 0 ? targets.join(' · ') : '-'}</dd>
            <dt>능선 가시율</dt>
            <dd>
              {sector.ridgeBins > 0
                ? `${pct(sector.preservation)} (${sector.visibleRidgeBins}° / ${sector.ridgeBins}°)`
                : '능선 없음'}
            </dd>
            <dt>능선 평균 앙각</dt>
            <dd>{sector.ridgeBins > 0 ? `${sector.ridgeAngle.toFixed(1)}°` : '-'}</dd>
          </dl>
          <label className="skyline-limit-toggle">
            <input type="checkbox" checked={showLimits} onChange={(e) => onToggleLimits(e.target.checked)} />
            높이 한계 보기 — 이 방향의 능선을 가리지 않는 최대 높이
          </label>
          {limits && (
            <dl className="skyline-metrics">
              <dt>시야 내 건물</dt>
              <dd>{limits.limits.size.toLocaleString()}동</dd>
              <dt>한계 초과</dt>
              <dd>{limits.over.toLocaleString()}동</dd>
              <dt>최대 초과</dt>
              <dd>
                {limits.maxExcessId
                  ? `${limits.maxExcess.toFixed(0)} m (${buildingName(limits.maxExcessId)})`
                  : '없음'}
              </dd>
              <dt>표시</dt>
              <dd>
                <span className="skyline-key over" /> 초과 <span className="skyline-key within" /> 한계 이내{' '}
                <span className="skyline-key surface" /> 한계면
              </dd>
            </dl>
          )}
        </div>
      ) : (
        <p className="skyline-view-empty">이 시점에서는 보이는 능선이 없어 조망 방향을 정할 수 없습니다.</p>
      )}
    </section>
  );
}
