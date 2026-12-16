import type { MetricStreamPoint } from '../types';
import { toSeconds } from './streamSummary';
import { athleteZones } from './zones';
import { kmToMi, mToFt } from './units';

/**
 * Running numbers from a recorded track, with no AI: mile splits, how much was running versus walking (the run-walk
 * plan alternates the two), time in heart-rate zones, cadence, and a pace/heart-rate series for the chart.
 * Speeds in the streams are km/h.
 */

/** At or above this speed it counts as running; between STOPPED_KMH and this, walking (about 13:25 /mi). */
export const RUN_KMH = 7.2;
const STOPPED_KMH = 1.5;
/** A run or walk stretch shorter than this is folded into its neighbours, so a GPS wobble doesn't split a stretch. */
const MIN_STRETCH_S = 15;
/** Speeds are averaged over this many seconds before classifying, for the same reason. */
const SPEED_WINDOW_S = 10;
const M_PER_MI = 1609.344;

export interface RunSplit { mile: number; distance_mi: number; seconds: number; pace_s_per_mi: number; avg_hr?: number; elevation_change_ft?: number }
export interface RunWalk {
  running_s: number; walking_s: number; stopped_s: number;
  run_stretches: number; walk_stretches: number;
  avg_run_pace_s_per_mi?: number; avg_walk_pace_s_per_mi?: number;
  stretches: { kind: 'run' | 'walk'; start_s: number; seconds: number; pace_s_per_mi?: number; avg_hr?: number }[];
}
export interface HrZoneTime { zone: string; name: string; min: number | null; max: number | null; seconds: number }
export interface RunPoint { time: number; pace_min_per_mi?: number; hr?: number; elevation_ft?: number }
export interface RunAnalysis {
  splits: RunSplit[];
  run_walk?: RunWalk;
  hr_zones: HrZoneTime[];
  /** Steps per minute while running (devices that report one leg are doubled) */
  avg_cadence_spm?: number;
  series: RunPoint[];
}

export function formatPace(secondsPerMile: number | undefined): string {
  if (secondsPerMile === undefined || !Number.isFinite(secondsPerMile) || secondsPerMile <= 0) return '–';
  const s = Math.round(secondsPerMile);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} /mi`;
}

const paceFromKmh = (kmh: number) => 3600 / kmToMi(kmh);

export function analyzeRun(points: MetricStreamPoint[] | undefined, opts: { lthr?: number | null } = {}): RunAnalysis | undefined {
  if (!points || points.length < 2) return undefined;
  const secs = toSeconds(points);
  if (secs.length < 60) return undefined;
  const n = secs.length;

  // Smoothed speed per second (km/h), undefined where there is no reading
  const speed: (number | undefined)[] = new Array(n);
  {
    let sum = 0; let count = 0;
    const half = Math.floor(SPEED_WINDOW_S / 2);
    const at = (i: number) => secs[i]?.speed;
    for (let i = 0; i < Math.min(n, half); i++) { const v = at(i); if (v !== undefined) { sum += v; count++; } }
    for (let i = 0; i < n; i++) {
      const add = i + half < n ? at(i + half) : undefined;
      if (add !== undefined) { sum += add; count++; }
      const drop = i - half - 1 >= 0 ? at(i - half - 1) : undefined;
      if (drop !== undefined) { sum -= drop; count--; }
      speed[i] = secs[i]?.speed !== undefined && count > 0 ? sum / count : undefined;
    }
  }
  const hasSpeed = speed.some((v) => v !== undefined && v > STOPPED_KMH);

  // Mile splits from distance covered (speed integrated over each second)
  const splits: RunSplit[] = [];
  if (hasSpeed) {
    let meters = 0; let splitStart = 0; let splitMeters = 0; let hrSum = 0; let hrCount = 0;
    let altStart = secs.find((s) => s?.alt !== undefined)?.alt;
    let lastAlt = altStart;
    const close = (end: number, partial: boolean) => {
      const seconds = end - splitStart;
      if (seconds <= 0 || splitMeters <= 0) return;
      const distance_mi = splitMeters / M_PER_MI;
      if (partial && distance_mi < 0.1) return;
      splits.push({
        mile: splits.length + 1, distance_mi: Math.round(distance_mi * 100) / 100, seconds,
        pace_s_per_mi: seconds / distance_mi,
        avg_hr: hrCount ? Math.round(hrSum / hrCount) : undefined,
        elevation_change_ft: altStart !== undefined && lastAlt !== undefined ? Math.round(mToFt(lastAlt - altStart)) : undefined,
      });
      splitStart = end; splitMeters = 0; hrSum = 0; hrCount = 0; altStart = lastAlt;
    };
    for (let i = 0; i < n; i++) {
      const v = secs[i]?.speed;
      const m = v !== undefined && v > 0 ? v / 3.6 : 0;
      meters += m; splitMeters += m;
      if (secs[i]?.hr !== undefined) { hrSum += secs[i].hr!; hrCount++; }
      if (secs[i]?.alt !== undefined) lastAlt = secs[i].alt;
      if (splitMeters >= M_PER_MI) close(i + 1, false);
    }
    close(n, true);
  }

  // Run versus walk stretches
  let run_walk: RunWalk | undefined;
  if (hasSpeed) {
    const kind: ('run' | 'walk' | 'stop' | undefined)[] = speed.map((v) => (v === undefined ? undefined : v >= RUN_KMH ? 'run' : v >= STOPPED_KMH ? 'walk' : 'stop'));
    // Raw stretches, then fold short ones into the previous stretch
    type Stretch = { kind: 'run' | 'walk' | 'stop'; start: number; end: number };
    const raw: Stretch[] = [];
    for (let i = 0; i < n; i++) {
      const k = kind[i];
      if (!k) continue;
      const last = raw[raw.length - 1];
      if (last && last.kind === k && last.end === i) last.end = i + 1;
      else raw.push({ kind: k, start: i, end: i + 1 });
    }
    const merged: Stretch[] = [];
    for (const s of raw) {
      const last = merged[merged.length - 1];
      if (last && (s.end - s.start < MIN_STRETCH_S || last.kind === s.kind)) last.end = s.end;
      else merged.push({ ...s });
    }
    const avg = (from: number, to: number, f: (i: number) => number | undefined) => {
      let sum = 0; let count = 0;
      for (let i = from; i < to; i++) { const v = f(i); if (v !== undefined) { sum += v; count++; } }
      return count ? sum / count : undefined;
    };
    const stretches = merged.filter((s) => s.kind !== 'stop').map((s) => {
      const kmh = avg(s.start, s.end, (i) => secs[i]?.speed);
      const hr = avg(s.start, s.end, (i) => secs[i]?.hr);
      return { kind: s.kind as 'run' | 'walk', start_s: s.start, seconds: s.end - s.start, pace_s_per_mi: kmh && kmh > 0 ? paceFromKmh(kmh) : undefined, avg_hr: hr !== undefined ? Math.round(hr) : undefined };
    });
    const total = (k: Stretch['kind']) => merged.filter((s) => s.kind === k).reduce((t, s) => t + s.end - s.start, 0);
    const avgPace = (k: 'run' | 'walk') => {
      const its = merged.filter((s) => s.kind === k);
      let meters = 0; let seconds = 0;
      for (const s of its) for (let i = s.start; i < s.end; i++) { const v = secs[i]?.speed; if (v !== undefined) { meters += v / 3.6; seconds++; } }
      return meters > 0 ? seconds / (meters / M_PER_MI) : undefined;
    };
    run_walk = {
      running_s: total('run'), walking_s: total('walk'), stopped_s: total('stop'),
      run_stretches: stretches.filter((s) => s.kind === 'run').length, walk_stretches: stretches.filter((s) => s.kind === 'walk').length,
      avg_run_pace_s_per_mi: avgPace('run'), avg_walk_pace_s_per_mi: avgPace('walk'),
      stretches,
    };
  }

  // Time in heart-rate zones (the athlete's LTHR zones, the same ones the plan names)
  const bands = athleteZones(null, opts.lthr ?? null).hr_zones_bpm;
  const hr_zones: HrZoneTime[] = bands.map((b) => ({ ...b, seconds: 0 }));
  if (hr_zones.length) {
    for (let i = 0; i < n; i++) {
      const hr = secs[i]?.hr;
      if (hr === undefined) continue;
      const z = hr_zones.find((b) => (b.min === null || hr >= b.min) && (b.max === null || hr <= b.max)) ?? (hr < (hr_zones[0].max ?? 0) ? hr_zones[0] : hr_zones[hr_zones.length - 1]);
      z.seconds++;
    }
  }

  // Cadence while running; one-leg readings (strides per minute, under 120) are doubled to steps
  let avg_cadence_spm: number | undefined;
  {
    let sum = 0; let count = 0;
    for (let i = 0; i < n; i++) {
      const c = secs[i]?.cad;
      if (c === undefined || (hasSpeed && (speed[i] ?? 0) < RUN_KMH)) continue;
      sum += c; count++;
    }
    if (count > 30) { const c = sum / count; avg_cadence_spm = Math.round(c < 120 ? c * 2 : c); }
  }

  // Chart series, thinned to about 600 points; pace is capped so a stop doesn't flatten the scale
  const step = Math.max(1, Math.round(n / 600));
  const series: RunPoint[] = [];
  for (let i = 0; i < n; i += step) {
    const v = speed[i];
    const alt = secs[i]?.alt;
    series.push({
      time: i,
      pace_min_per_mi: v !== undefined && v >= STOPPED_KMH ? Math.min(25, paceFromKmh(v) / 60) : undefined,
      hr: secs[i]?.hr,
      elevation_ft: alt !== undefined ? Math.round(mToFt(alt)) : undefined,
    });
  }

  return { splits, run_walk, hr_zones, avg_cadence_spm, series };
}
