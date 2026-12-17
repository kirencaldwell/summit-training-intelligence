import type { MetricStreamPoint } from '../types';
import { selectionStats, smooth, toSeconds, type SelectionStats } from './streamSummary';

export interface Climb extends SelectionStats {
  start_min: number;
  minutes: number;
  gain_ft_net: number;
}

const M_TO_FT = 3.28084;
/** A climb gains at least this much (net, smoothed altitude). */
const MIN_GAIN_M = 25;
const MIN_SECONDS = 120;
/** A dip deeper than this (or a quarter of the gain so far, whichever is more) ends the climb. */
const MAX_DIP_M = 8;
/** Climbing means gaining STEP_M at least every MAX_FLAT_S seconds. */
const STEP_M = 2;
const MAX_FLAT_S = 75;
const round = (n: number, d = 0) => { const f = 10 ** d; return Math.round(n * f) / f; };

/**
 * The climbs of an activity, found from its altitude: stretches from a low point to the next high point that gain
 * 25 m+ over 2 min+ without dropping back more than a short dip. Each comes with the effort on it (power, NP,
 * % of FTP, HR, cadence, grade) so a plan's "climbs at X W" can be checked. Works for virtual rides too: Zwift
 * records the game's altitude.
 */
export function findClimbs(points: MetricStreamPoint[] | undefined, ftp?: number): Climb[] {
  if (!points || points.length < 10) return [];
  const secs = toSeconds(points);
  const alt = smooth(secs, 'alt', 30);
  const out: Climb[] = [];
  let low = -1;
  let peak = -1;
  // The last second the climb was still going up (by STEP_M since the one before): a long flat ends the climb there,
  // so two climbs joined by a plateau come out as two
  let rising = -1;
  const close = () => {
    if (low >= 0 && peak > low) {
      const gain = alt[peak]! - alt[low]!;
      if (gain >= MIN_GAIN_M && peak - low >= MIN_SECONDS) {
        const stats = selectionStats(points, low, peak, ftp);
        if (stats) out.push({ start_min: round(low / 60, 1), minutes: round((peak - low) / 60, 1), gain_ft_net: round(gain * M_TO_FT), ...stats });
      }
    }
  };
  for (let i = 0; i < alt.length; i++) {
    const a = alt[i];
    if (a === undefined) continue;
    if (low < 0) { low = i; peak = i; rising = i; continue; }
    if (a >= alt[rising]! + STEP_M) rising = i;
    if (peak > low && i - rising > MAX_FLAT_S) {
      peak = rising;
      close();
      low = i; peak = i; rising = i;
      continue;
    }
    if (a > alt[peak]!) { peak = i; continue; }
    const gain = alt[peak]! - alt[low]!;
    if (alt[peak]! - a > Math.max(MAX_DIP_M, gain * 0.25)) {
      close();
      low = i; peak = i; rising = i;
    } else if (a < alt[low]! && peak === low) {
      low = i; peak = i; rising = i;
    }
  }
  close();
  return out;
}
