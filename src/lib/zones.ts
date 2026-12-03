import { getHrZoneRanges } from './trainingMath';

export interface ZoneBand { zone: string; name: string; min: number | null; max: number | null }

const POWER_ZONES: { zone: string; name: string; from: number; to: number | null }[] = [
  { zone: 'Z1', name: 'Active recovery', from: 0, to: 0.55 },
  { zone: 'Z2', name: 'Endurance', from: 0.55, to: 0.75 },
  { zone: 'Z3', name: 'Tempo', from: 0.75, to: 0.90 },
  { zone: 'Z4', name: 'Threshold', from: 0.90, to: 1.05 },
  { zone: 'Z5', name: 'VO2max', from: 1.05, to: 1.20 },
  { zone: 'Z6', name: 'Anaerobic', from: 1.20, to: 1.50 },
  { zone: 'Z7', name: 'Neuromuscular', from: 1.50, to: null },
];
const HR_NAMES = ['Recovery', 'Endurance', 'Tempo', 'Threshold', 'VO2max'];

/**
 * The athlete's training zones as numbers, computed from FTP and LTHR with the same thresholds the app scores rides by.
 * A session that says "Zone 2" must mean these bpm and watts, so the coach is given them rather than left to guess.
 */
export function athleteZones(ftp?: number | null, lthr?: number | null) {
  const hr: ZoneBand[] = (lthr ? getHrZoneRanges(lthr) : null)?.map((z, i) => ({ zone: `Z${i + 1}`, name: HR_NAMES[i], min: z.minBpm, max: z.maxBpm })) ?? [];
  const power: ZoneBand[] = ftp
    ? POWER_ZONES.map((z) => ({ zone: z.zone, name: z.name, min: z.from === 0 ? null : Math.round(ftp * z.from), max: z.to === null ? null : Math.round(ftp * z.to) - 1 }))
    : [];
  return { ftp: ftp ?? null, lthr: lthr ?? null, hr_zones_bpm: hr, power_zones_watts: power };
}
