import { lonLatToMeters } from './geo';
import { azimuthOf, binOf } from './skyline';
import { inSector, type ViewSector } from './view-sector';

/**
 * Representative viewpoints for the skyline study. Coordinates are approximate
 * (within tens of meters); adjust lon/lat here if a point should sit elsewhere.
 */
export interface NamedViewpoint {
  key: string;
  name: string;
  lon: number;
  lat: number;
  x: number;
  z: number;
}

const RAW: { key: string; name: string; lon: number; lat: number }[] = [
  { key: 'gwanghwamun', name: '광화문광장', lon: 126.9768, lat: 37.572 },
  { key: 'namdaemun', name: '남대문(숭례문)', lon: 126.9753, lat: 37.56 },
  { key: 'euljiro', name: '을지로입구', lon: 126.9826, lat: 37.566 },
  { key: 'cheonggye', name: '청계광장', lon: 126.978, lat: 37.569 },
];

export const VIEWPOINTS: NamedViewpoint[] = RAW.map((v) => {
  const [x, z] = lonLatToMeters(v.lon, v.lat);
  return { ...v, x, z };
});

/**
 * Mountains a view may be aimed at, used only to name what a direction looks towards.
 * Summit positions are approximate (within a few hundred meters).
 */
const LANDMARKS: { name: string; x: number; z: number }[] = [
  { name: '북악산', lon: 126.9737, lat: 37.5935 },
  { name: '인왕산', lon: 126.9581, lat: 37.5847 },
  { name: '북한산', lon: 126.9779, lat: 37.6589 },
  { name: '낙산', lon: 127.0075, lat: 37.5806 },
  { name: '남산', lon: 126.9882, lat: 37.5512 },
  { name: '안산', lon: 126.9457, lat: 37.5773 },
  { name: '관악산', lon: 126.9639, lat: 37.4451 },
].map((m) => {
  const [x, z] = lonLatToMeters(m.lon, m.lat);
  return { name: m.name, x, z };
});

/** Names of the mountains whose summit direction falls inside the cone. */
export function targetsInSector(
  viewpoint: [number, number],
  sector: Pick<ViewSector, 'firstBin' | 'binCount'>,
): string[] {
  return LANDMARKS.filter((m) => inSector(sector, binOf(azimuthOf(m.x - viewpoint[0], m.z - viewpoint[1])))).map(
    (m) => m.name,
  );
}
