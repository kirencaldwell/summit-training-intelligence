import { dataService } from '../src/lib/supabase';
import { calculatePMC, resolveTss } from '../src/lib/trainingMath';
import { getLocalDateString, getWeekStartDate } from '../src/lib/trainingSessions';

const addDays = (date: string, n: number) => { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const round = (n: number, p = 1) => Math.round(n * 10 ** p) / 10 ** p;

/**
 * A finished, read-only summary of the training data for the personal coach: fitness, this week and next days'
 * plan, recent activities (no streams or routes) and goals. Never includes keys, tokens or settings.
 */
export async function trainingSummary() {
  const today = getLocalDateString();
  const [profile, activities, sessions, goals] = await Promise.all([
    dataService.getProfile(), dataService.getActivities(), dataService.getTrainingSessions(), dataService.getGoals(),
  ]);
  const load = { ftp: profile.ftp, lthr: profile.lthr, weight_kg: profile.weight_kg };
  const pmc = calculatePMC(activities, 60, load).sort((a, b) => a.date.localeCompare(b.date));
  const at = (daysAgo: number) => pmc.find((p) => p.date === addDays(today, -daysAgo)) ?? pmc[pmc.length - 1];
  const last = pmc[pmc.length - 1];
  const fitness = last && {
    asOf: last.date, ctl: round(last.ctl), atl: round(last.atl), form_tsb: round(last.tsb),
    ctl_7d_ago: round(at(7).ctl), ctl_28d_ago: round(at(28).ctl),
  };

  const plan = sessions.filter((s) => s.status === 'ACCEPTED' || s.status === 'COMPLETED');
  const brief = (s: (typeof sessions)[number]) => ({
    date: s.session_date, title: s.title, sport: s.sport_type, minutes: s.duration_minutes, focus: s.focus,
    details: s.details, target_tss: s.target_tss ?? null, status: s.status,
  });
  const weekStart = getWeekStartDate(today);
  const week = plan.filter((s) => s.week_start_date === weekStart);
  const recent = activities
    .filter((a) => a.start_date.slice(0, 10) >= addDays(today, -14))
    .sort((a, b) => b.start_date.localeCompare(a.start_date))
    .map((a) => ({
      date: a.start_date.slice(0, 10), title: a.title, sport: a.sport_type,
      minutes: Math.round((a.moving_time_seconds || a.duration_seconds) / 60), km: round(a.distance_meters / 1000),
      climb_m: Math.round(a.total_elevation_gain_m), avg_hr: a.avg_hr ?? null, tss: Math.round(resolveTss(a, load).tss),
    }));

  return {
    asOf: today,
    athlete: { weight_kg: profile.weight_kg, ftp: profile.ftp, notes: profile.notes ?? null },
    fitness,
    today: plan.filter((s) => s.session_date === today).map(brief),
    next_7_days: plan.filter((s) => s.session_date > today && s.session_date <= addDays(today, 7)).map(brief).sort((a, b) => a.date.localeCompare(b.date)),
    this_week: {
      start: weekStart, planned_sessions: week.length, completed_sessions: week.filter((s) => s.status === 'COMPLETED').length,
      planned_tss: week.reduce((t, s) => t + (s.target_tss ?? 0), 0),
    },
    last_14_days: recent,
    goals: goals.filter((g) => g.status === 'ACTIVE' || g.status === undefined).map((g) => ({
      name: g.name, priority: g.priority, target_date: g.target_date ?? null, summary: g.objective_summary,
    })),
  };
}
