import type { Activity, AthleteProfile } from '../types';
import { isEbike } from './tags';
import { addDaysToDateOnly, getLocalDateString } from './trainingSessions';

/**
 * Estimated calories burned per day, as a range. Three parts:
 * - resting: Mifflin-St Jeor from weight, height, age and sex, +/-10% (the equation's typical error);
 * - everyday: non-exercise movement plus digesting food, 25-45% of resting (desk job with some walking);
 * - exercise: each activity's calories above resting. Rides with power use the work done (kJ) at 20-25% gross
 *   efficiency, which is the most accurate number available; runs use about 1 kcal per kg per km; hikes add the
 *   work of lifting body and pack; everything else uses a MET range for the sport.
 * It is an estimate for fuelling and context, not a target: the weight trend is the real measure of balance.
 */

export interface Range { low: number; high: number }
export interface ActivityEnergy { id: string; title: string; sport: string; low: number; high: number; basis: string }
export interface DayEnergy { date: string; resting: Range; everyday: Range; exercise: Range; total: Range; activities: ActivityEnergy[] }

const KCAL_PER_KJ = 1 / 4.184;
const G = 9.81;

/** What's missing from the profile for the estimate, in the athlete's words. Empty when it can be computed. */
export function missingForEnergy(p: Pick<AthleteProfile, 'weight_kg' | 'height_cm' | 'birth_year' | 'sex'>): string[] {
  const out: string[] = [];
  if (!(p.weight_kg > 0)) out.push('weight');
  if (!(Number(p.height_cm) > 0)) out.push('height');
  if (!(Number(p.birth_year) > 1900)) out.push('birth year');
  if (p.sex !== 'male' && p.sex !== 'female') out.push('sex');
  return out;
}

/** Mifflin-St Jeor resting calories per day. */
export function restingKcal(p: Pick<AthleteProfile, 'weight_kg' | 'height_cm' | 'birth_year' | 'sex'>, date: string): number | undefined {
  if (missingForEnergy(p).length) return undefined;
  const age = Number(date.slice(0, 4)) - Number(p.birth_year);
  return 10 * p.weight_kg + 6.25 * Number(p.height_cm) - 5 * age + (p.sex === 'male' ? 5 : -161);
}

/** MET ranges (gross) for activities without power or a pace-based estimate. */
const MET: Record<string, [number, number]> = {
  cycling: [6, 9],
  ebike: [3.5, 5],
  zwift: [5, 8],
  skimo: [8, 11],
  backcountry_skiing: [7, 10],
  resort_skiing: [4, 6],
  workout: [3, 5],
  running: [8, 11],
  weighted_hiking: [5, 7],
  scrambling: [5, 7],
};

const seconds = (a: Activity) => a.moving_time_seconds || a.duration_seconds || 0;

/** Calories an activity burned above resting (so it adds to resting + everyday without counting the same minutes twice). */
export function activityKcal(a: Activity, weightKg: number, restingPerDay: number): ActivityEnergy {
  const hours = seconds(a) / 3600;
  const restingDuring = (restingPerDay / 24) * hours;
  const km = (a.distance_meters || 0) / 1000;
  const net = (low: number, high: number, basis: string): ActivityEnergy => ({
    id: a.id, title: a.title, sport: a.sport_type, basis,
    low: Math.max(0, Math.round(low)), high: Math.max(0, Math.round(high)),
  });

  // Before power: a running watt (watch or footpod) is not a bike watt, so runs go by distance
  if (a.sport_type === 'running' && km > 0.3) {
    return net(weightKg * km * 0.9, weightKg * km * 1.05, `running: ${km.toFixed(1)} km at about 1 kcal per kg per km`);
  }
  if (a.sport_type !== 'running' && (a.avg_power ?? 0) > 0 && !isEbike(a) && hours > 0) {
    const kj = (a.avg_power! * seconds(a)) / 1000;
    return net(kj * KCAL_PER_KJ / 0.25 - restingDuring, kj * KCAL_PER_KJ / 0.2 - restingDuring, `power: ${Math.round(kj)} kJ of work`);
  }
  if ((a.sport_type === 'weighted_hiking' || a.sport_type === 'scrambling') && hours > 0) {
    // Walking at about 2-3 MET above resting, plus lifting body and pack up the climb at 20-25% efficiency
    const load = weightKg + (a.pack_weight_kg ?? 0);
    const climb = (load * (a.total_elevation_gain_m || 0) * G) / 1000 * KCAL_PER_KJ;
    return net(2 * weightKg * hours + climb / 0.25, 3 * weightKg * hours + climb / 0.2, `walking plus ${Math.round(a.total_elevation_gain_m || 0)} m of climbing${a.pack_weight_kg ? ` with a ${Math.round(a.pack_weight_kg)} kg pack` : ''}`);
  }
  const key = (a.sport_type === 'cycling' && isEbike(a)) ? 'ebike' : a.sport_type;
  const [lo, hi] = MET[key] ?? [3, 6];
  return net((lo - 1) * weightKg * hours, (hi - 1) * weightKg * hours, `${key === 'ebike' ? 'e-bike' : key.replace(/_/g, ' ')}: ${lo}-${hi} MET`);
}

const localDay = (a: Activity) => getLocalDateString(new Date(a.start_date));

/** The day's estimated burn, or undefined when the profile lacks what resting needs. */
export function dayEnergy(profile: AthleteProfile, activities: Activity[], date: string): DayEnergy | undefined {
  const rest = restingKcal(profile, date);
  if (rest === undefined) return undefined;
  const resting = { low: Math.round(rest * 0.9), high: Math.round(rest * 1.1) };
  const everyday = { low: Math.round(rest * 0.25), high: Math.round(rest * 0.45) };
  const list = activities.filter((a) => localDay(a) === date).map((a) => activityKcal(a, profile.weight_kg, rest));
  const exercise = { low: list.reduce((t, x) => t + x.low, 0), high: list.reduce((t, x) => t + x.high, 0) };
  return {
    date, resting, everyday, exercise, activities: list,
    total: { low: resting.low + everyday.low + exercise.low, high: resting.high + everyday.high + exercise.high },
  };
}

/** The last `days` days, oldest first, ending today. */
export function recentEnergy(profile: AthleteProfile, activities: Activity[], days: number, today = getLocalDateString()): DayEnergy[] {
  const out: DayEnergy[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = dayEnergy(profile, activities, addDaysToDateOnly(today, -i));
    if (d) out.push(d);
  }
  return out;
}
