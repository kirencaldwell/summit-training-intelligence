import type { MetricStreamPoint } from '../types';
import { toSeconds } from './streamSummary';
import { athleteZones } from './zones';

export interface HrZoneTime { zone: string; name: string; min: number | null; max: number | null; seconds: number }

/** Seconds spent in each of the athlete's LTHR heart-rate zones (the zones the plan names), from a recorded track. */
export function hrZoneTimes(points: MetricStreamPoint[] | undefined, lthr?: number | null): HrZoneTime[] {
  const bands = athleteZones(null, lthr ?? null).hr_zones_bpm;
  if (!points || points.length < 2 || bands.length === 0) return [];
  const secs = toSeconds(points);
  const zones: HrZoneTime[] = bands.map((b) => ({ ...b, seconds: 0 }));
  for (const s of secs) {
    const hr = s?.hr;
    if (hr === undefined) continue;
    const z = zones.find((b) => (b.min === null || hr >= b.min) && (b.max === null || hr <= b.max)) ?? zones[zones.length - 1];
    z.seconds++;
  }
  return zones.some((z) => z.seconds > 0) ? zones : [];
}
