import { timingSafeEqual } from 'node:crypto';
import { findClimbs } from '../src/lib/climbs';
import { missingForEnergy, recentEnergy } from '../src/lib/energy';
import { goalConflicts } from '../src/lib/goalConflicts';
import { hrZoneTimes } from '../src/lib/hrZoneTime';
import { analyzeRun, formatPace } from '../src/lib/runAnalysis';
import { powerCurve, sampleSpacingSeconds, selectionStats, summarizeStreams } from '../src/lib/streamSummary';
import { syncFromIntervals } from '../src/lib/intervals';
import { assessReadiness } from '../src/lib/morningCheck';
import { readSnapshots, refreshReadiness, snapshotFor } from '../src/lib/readiness';
import { syncMorningState } from '../src/lib/sharedState';
import { dataService } from '../src/lib/supabase';
import { goalProgress } from '../src/lib/trainingLog';
import { calculatePMC, resolveTss } from '../src/lib/trainingMath';
import { evaluateMetric, isKneeFlare, metricUnit, metricValueAt, stableId, withBaselines, type MetricContext, type TrackingMetric } from '../src/lib/trackingMetrics';
import { addDaysToDateOnly, getLocalDateString, getWeekStartDate } from '../src/lib/trainingSessions';
import { buildWeekBudget, defaultCheckIn, readDayNote, type CheckIn } from '../src/lib/weekBudget';
import { isEbike } from '../src/lib/tags';
import { athleteZones } from '../src/lib/zones';
import type { Activity, AthleteProfile, Goal, TrainingSession } from '../src/types';
import { signIn } from './job';
import { trainingSummary } from './summary';

/**
 * The Summit MCP: the coach's tools for a Claude Code session. The dashboard reads the same account, so whatever is
 * written here shows in the app. Numbers (load budget, zones, readiness, conflicts) are software; the model phrases them
 * and chooses sessions. It speaks MCP's streamable HTTP in its simplest form: one JSON reply per POST, no streaming.
 */

const SPORTS = ['cycling', 'zwift', 'skimo', 'backcountry_skiing', 'resort_skiing', 'scrambling', 'weighted_hiking', 'running', 'workout'] as const;
const DATE = { type: 'string', description: 'YYYY-MM-DD' } as const;
const round = (n: number, p = 1) => Math.round(n * 10 ** p) / 10 ** p;
const isDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

type Args = Record<string, any>;
interface Tool { name: string; description: string; input: Record<string, unknown>; required?: string[]; run: (a: Args) => Promise<unknown> }

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });

async function load() {
  const [profile, activities] = await Promise.all([dataService.getProfile(), dataService.getActivities()]);
  const lp = { ftp: profile.ftp, lthr: profile.lthr, weight_kg: profile.weight_kg };
  const pmc = calculatePMC(activities, 120, lp).sort((a, b) => a.date.localeCompare(b.date));
  return { profile, activities, lp, pmc };
}

const briefSession = (s: TrainingSession) => ({
  id: s.id, date: s.session_date, title: s.title, sport: s.sport_type, minutes: s.duration_minutes, focus: s.focus, purpose: s.purpose ?? null, details: s.details,
  target_tss: s.target_tss ?? null, status: s.status, linked_activity_ids: s.completed_activity_ids ?? [], completion_notes: s.completion_notes ?? null,
});

/** The activity's day in the athlete's time zone (start_date is UTC; an evening ride is the next day in UTC). */
const localDay = (a: { start_date: string }) => getLocalDateString(new Date(a.start_date));

/** Typical commute rides from history (median length and TSS), road and e-bike apart. */
function commuteStats(activities: Activity[], lp: { ftp?: number; lthr?: number; weight_kg?: number }, days = 60) {
  const from = addDaysToDateOnly(getLocalDateString(), -days);
  const tagged = (x: Activity) => Boolean(x.tags?.includes('commute')) || /commut/i.test(x.title);
  // Commutes are rarely tagged: without a tag, a short weekday cycling ride is taken to be one (weekday in local time)
  const weekday = (x: Activity) => new Date(`${localDay(x)}T12:00:00Z`).getUTCDay();
  const guess = (x: Activity) => x.sport_type === 'cycling' && ![0, 6].includes(weekday(x)) && (x.moving_time_seconds || x.duration_seconds) >= 15 * 60 && (x.moving_time_seconds || x.duration_seconds) <= 60 * 60;
  const inRange = activities.filter((x) => localDay(x) >= from);
  const anyTagged = inRange.some(tagged);
  const rows = inRange.filter((x) => (anyTagged ? tagged(x) : guess(x)))
    .map((x) => ({ minutes: (x.moving_time_seconds || x.duration_seconds) / 60, tss: resolveTss(x, lp).tss, ebike: isEbike(x) || /e-?bike/i.test(x.title) }));
  const med = (xs: number[]) => { const s = [...xs].sort((p, q) => p - q); return s.length ? round(s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };
  const stat = (r: typeof rows) => ({ count: r.length, median_minutes: med(r.map((x) => x.minutes)), median_tss: med(r.map((x) => x.tss)), max_tss: r.length ? Math.round(Math.max(...r.map((x) => x.tss))) : null });
  return { since: from, basis: anyTagged ? 'rides tagged or titled commute' : 'no rides are tagged commute, so short weekday cycling rides (15-60 min) were counted; tag commutes with update_activity to make this exact', all: stat(rows), road: stat(rows.filter((r) => !r.ebike)), ebike: stat(rows.filter((r) => r.ebike)) };
}

/**
 * A planned commute's TSS is held to at least 80% of the athlete's typical one (road or e-bike), because commutes planned
 * at a fraction of what they really are made weeks look light on paper and the real load overshoot the plan.
 */
async function commuteFloor(title: string, details: string, tss: number | undefined): Promise<{ tss?: number; note?: string }> {
  if (!/commut/i.test(title)) return { tss };
  const { activities, lp } = await load();
  const st = commuteStats(activities, lp);
  const ebike = /e-?bike/i.test(`${title} ${details}`);
  const kind = ebike ? st.ebike : st.road;
  if (kind.count < 5 || kind.median_tss === null) return { tss };
  const typical = Math.round(kind.median_tss);
  if (tss !== undefined && tss >= typical * 0.8) return { tss };
  return { tss: typical, note: `target_tss ${tss === undefined ? 'unset' : `raised from ${tss}`} to ${typical}, the median of the athlete's last ${kind.count} ${ebike ? 'e-bike' : 'road'} commutes` };
}

const briefActivity = (a: Activity, lp: { ftp?: number; lthr?: number; weight_kg?: number }) => ({
  id: a.id, date: localDay(a), title: a.title, sport: a.sport_type,
  minutes: Math.round((a.moving_time_seconds || a.duration_seconds) / 60), km: round(a.distance_meters / 1000), climb_m: Math.round(a.total_elevation_gain_m),
  avg_hr: a.avg_hr ?? null, avg_power: a.avg_power ?? null, normalized_power: a.normalized_power ?? null, tss: Math.round(resolveTss(a, lp).tss),
  // null means "never rated": a missing rating is not a rating of zero
  ...(a.sport_type === 'running' ? { miles: round(a.distance_meters / 1609.344, 2), pace_per_mile: paceText(a) } : {}),
  knee: a.knee_discomfort_level ?? null, rpe: a.perceived_exertion ?? null, tags: a.tags ?? [], notes: a.effort_notes ?? null,
});

/** Moving pace as m:ss per mile, or null without distance. */
function paceText(a: Activity): string | null {
  const sec = a.moving_time_seconds || a.duration_seconds;
  const mi = a.distance_meters / 1609.344;
  if (!(mi > 0.05) || !(sec > 0)) return null;
  const perMi = Math.round(sec / mi);
  return `${Math.floor(perMi / 60)}:${String(perMi % 60).padStart(2, '0')}`;
}

/** Running by week (Monday start, local days): runs, time, miles, average pace and HR, longest run, knee ratings. */
function runningStats(activities: Activity[], weeks = 8) {
  const thisWeek = getWeekStartDate(getLocalDateString());
  const from = addDaysToDateOnly(thisWeek, -7 * (weeks - 1));
  const runs = activities.filter((x) => x.sport_type === 'running' && localDay(x) >= from).sort((p, q) => localDay(p).localeCompare(localDay(q)));
  const out = [];
  for (let i = 0; i < weeks; i++) {
    const start = addDaysToDateOnly(from, 7 * i);
    const end = addDaysToDateOnly(start, 6);
    const w = runs.filter((x) => localDay(x) >= start && localDay(x) <= end);
    const sec = w.reduce((t, x) => t + (x.moving_time_seconds || x.duration_seconds), 0);
    const mi = w.reduce((t, x) => t + x.distance_meters / 1609.344, 0);
    const hr = w.filter((x) => x.avg_hr);
    const rated = w.filter((x) => x.knee_discomfort_level !== null && x.knee_discomfort_level !== undefined);
    const longest = w.reduce<Activity | null>((b, x) => (!b || (x.moving_time_seconds || x.duration_seconds) > (b.moving_time_seconds || b.duration_seconds) ? x : b), null);
    out.push({
      week_start: start, runs: w.length, minutes: Math.round(sec / 60), miles: round(mi, 1),
      avg_pace_per_mile: mi > 0.05 ? paceText({ moving_time_seconds: sec, duration_seconds: sec, distance_meters: mi * 1609.344 } as Activity) : null,
      avg_hr: hr.length ? Math.round(hr.reduce((t, x) => t + (x.moving_time_seconds || x.duration_seconds) * x.avg_hr!, 0) / hr.reduce((t, x) => t + (x.moving_time_seconds || x.duration_seconds), 0)) : null,
      longest_run_minutes: longest ? Math.round((longest.moving_time_seconds || longest.duration_seconds) / 60) : null,
      max_knee: rated.length ? Math.max(...rated.map((x) => x.knee_discomfort_level!)) : null,
    });
  }
  return { weeks: out, runs: runs.map((x) => ({ id: x.id, date: localDay(x), title: x.title, minutes: Math.round((x.moving_time_seconds || x.duration_seconds) / 60), miles: round(x.distance_meters / 1609.344, 2), pace_per_mile: paceText(x), avg_hr: x.avg_hr ?? null, knee: x.knee_discomfort_level ?? null, rpe: x.perceived_exertion ?? null })) };
}

const profileOut = (p: AthleteProfile) => ({ ftp: p.ftp, lthr: p.lthr, max_hr: p.max_hr, weight_kg: p.weight_kg, height_cm: p.height_cm ?? null, birth_year: p.birth_year ?? null, sex: p.sex ?? null, notes: p.notes ?? null });

const goalOut = (g: Goal) => ({
  id: g.id, name: g.name, priority: g.priority, status: g.status, sport: g.sport_type, target_date: g.target_date ?? null, summary: g.objective_summary,
  notes: g.notes ?? null, phases: g.periodization_phases ?? [], milestones: g.milestones ?? [],
});

function goalFields(a: Args): Partial<Goal> {
  const out: Partial<Goal> = {};
  if (typeof a.name === 'string') out.name = a.name.trim();
  if (typeof a.objective_summary === 'string') out.objective_summary = a.objective_summary;
  if (typeof a.notes === 'string') out.notes = a.notes;
  if (typeof a.sport_type === 'string') out.sport_type = a.sport_type as Goal['sport_type'];
  if (a.target_date === null) out.target_date = undefined;
  else if (a.target_date !== undefined) { if (!isDate(a.target_date)) throw new Error('target_date must be YYYY-MM-DD'); out.target_date = a.target_date; }
  if (a.priority !== undefined) { if (!['A_RACE', 'B_RACE', 'TRAINING_MILESTONE'].includes(a.priority)) throw new Error('priority must be A_RACE, B_RACE or TRAINING_MILESTONE'); out.priority = a.priority; }
  if (a.status !== undefined) { if (!['ACTIVE', 'COMPLETED', 'DEPRIORITIZED'].includes(a.status)) throw new Error('status must be ACTIVE, COMPLETED or DEPRIORITIZED'); out.status = a.status; }
  if (Array.isArray(a.phases)) out.periodization_phases = a.phases.map((p: Args) => ({ name: String(p.name), focus: String(p.focus ?? ''), weeks: Number(p.weeks), target_ctl: p.target_ctl === undefined ? undefined : Number(p.target_ctl) }));
  if (Array.isArray(a.milestones)) out.milestones = a.milestones.map((m: Args) => ({ title: String(m.title), target_date: m.target_date, target_metric: m.target_metric, completed: Boolean(m.completed) }));
  return out;
}

function sessionFields(a: Args): Partial<TrainingSession> {
  const out: Partial<TrainingSession> = {};
  if (a.date !== undefined) { if (!isDate(a.date)) throw new Error('date must be YYYY-MM-DD'); out.session_date = a.date; out.week_start_date = getWeekStartDate(a.date); }
  if (typeof a.title === 'string') out.title = a.title.trim().slice(0, 100);
  if (a.sport !== undefined) { if (!(SPORTS as readonly string[]).includes(a.sport)) throw new Error(`sport must be one of ${SPORTS.join(', ')}`); out.sport_type = a.sport; }
  if (a.minutes !== undefined) { const m = Math.round(Number(a.minutes)); if (!(m > 0 && m <= 720)) throw new Error('minutes must be 1-720'); out.duration_minutes = m; }
  if (typeof a.focus === 'string') out.focus = a.focus.slice(0, 80);
  if (typeof a.details === 'string') out.details = a.details.slice(0, 1500);
  if (a.purpose === null) out.purpose = null;
  else if (typeof a.purpose === 'string') out.purpose = a.purpose.trim().slice(0, 140) || null;
  if (a.target_tss !== undefined) { const t = Math.round(Number(a.target_tss)); if (!(t >= 0 && t <= 1000)) throw new Error('target_tss must be 0-1000'); out.target_tss = t; }
  if (a.status !== undefined) { if (!['PROPOSED', 'ACCEPTED', 'COMPLETED', 'DECLINED'].includes(a.status)) throw new Error('bad status'); out.status = a.status; }
  return out;
}

async function sessionById(id: string) {
  const s = (await dataService.getTrainingSessions()).find((x) => x.id === id);
  if (!s) throw new Error(`No session with id ${id}.`);
  return s;
}

const checkIn = (a: Args, weekStart: string, today: string): CheckIn => {
  const base = defaultCheckIn(weekStart, today);
  const overrides: Record<string, { available?: boolean; max_minutes?: number; note?: string }> = a.days ?? {};
  return {
    ...base,
    feel: ['fresh', 'normal', 'tired'].includes(a.feel) ? a.feel : 'normal',
    notes: typeof a.notes === 'string' ? a.notes : '',
    days: base.days.map((d) => {
      const o = overrides[d.date];
      if (!o) return d;
      const fromNote = o.note ? readDayNote(o.note) : {};
      return { ...d, ...fromNote, ...(o.available !== undefined ? { available: o.available } : {}), ...(o.max_minutes !== undefined ? { max_minutes: o.max_minutes } : {}), note: o.note };
    }),
  };
};

const tools: Tool[] = [
  {
    name: 'get_training_summary', description: 'Fitness, today\'s and the next 7 days\' sessions, this week, the last 14 days of activities and active goals. Start here.',
    input: obj({}), run: () => trainingSummary(),
  },
  {
    name: 'get_zones', description: 'The athlete\'s heart-rate zones in bpm and power zones in watts, from their FTP and LTHR. Use these numbers whenever a session says "Zone 2": a zone name must match them.',
    input: obj({}), run: async () => { const p = await dataService.getProfile(); return athleteZones(p.ftp, p.lthr); },
  },
  {
    name: 'get_week_budget',
    description: 'The weekly load budget computed by software: target TSS and range, the week-over-week limit, hard-day limit, per-day slots and the plain reasons. Describe availability with `days` (per date: available, max_minutes or a note like "commute there and back"). Build the week\'s sessions to fit it, then save them with create_session.',
    input: obj({
      week_start: { ...DATE, description: 'Monday of the week; default is the current week' },
      feel: { type: 'string', enum: ['fresh', 'normal', 'tired'] }, notes: { type: 'string', description: 'The athlete\'s notes for the week; mentions of illness or pain ease the load' },
      days: { type: 'object', description: 'Keyed by date: { available?: boolean, max_minutes?: number, note?: string }' },
    }),
    run: async (a) => {
      const today = getLocalDateString();
      const weekStart = isDate(a.week_start) ? a.week_start : getWeekStartDate(today);
      const { pmc, activities, lp } = await load();
      const [goals, sessions] = await Promise.all([dataService.getGoals(), dataService.getTrainingSessions()]);
      const budget = buildWeekBudget({ checkIn: checkIn(a, weekStart, today), pmc, goals, sessions, today });
      const last = pmc[pmc.length - 1];
      return { ...budget, zones: athleteZones(lp.ftp, lp.lthr), current_fitness: last && { ctl: round(last.ctl), atl: round(last.atl), tsb: round(last.tsb) }, goal_conflicts: goalConflicts(goals, pmc, today), activities_in_log: activities.length };
    },
  },
  {
    name: 'get_readiness', description: 'Today\'s recovery from COROS (sleep, HRV, resting HR, recovery %), judged by software against the athlete\'s own norms. A sleep score of 0 or an implausible HRV is ignored; easing needs two kinds of usable reading.',
    input: obj({ refresh: { type: 'boolean', description: 'Fetch from COROS now (default true)' } }),
    run: async (a) => {
      const today = getLocalDateString();
      await syncMorningState(today).catch(() => undefined);
      let error: string | undefined;
      if (a.refresh !== false) await refreshReadiness(today).catch((e) => { error = e instanceof Error ? e.message : String(e); });
      const snap = snapshotFor(today);
      if (!snap) return { date: today, available: false, error: error ?? 'No reading for today yet.' };
      return { date: today, available: true, fetch_error: error, facts: snap.facts, assessment: assessReadiness(snap.facts, Object.values(readSnapshots()), today) };
    },
  },
  {
    name: 'get_goal_progress', description: 'Each active goal against its phase plan: status, CTL now versus where the plan says it should be, the weekly CTL rise needed, plus conflicts and duplicates between goals.',
    input: obj({}),
    run: async () => {
      const today = getLocalDateString();
      const { pmc } = await load();
      const goals = await dataService.getGoals();
      return {
        goals: goals.filter((g) => g.status === 'ACTIVE').map((g) => {
          const p = goalProgress(g, pmc, today);
          return { ...goalOut(g), progress: { status: p.status, ctl_now: p.actualCtl && round(p.actualCtl), ctl_expected: p.expectedCtl && round(p.expectedCtl), next_target: p.nextTarget ?? null, ctl_rise_needed_per_week: p.neededRampPerWeek && round(p.neededRampPerWeek), ctl_rise_last_4_weeks: p.recentRampPerWeek && round(p.recentRampPerWeek), tracked_metrics: g.tracking_metrics ?? [] } };
        }),
        conflicts: goalConflicts(goals, pmc, today),
      };
    },
  },
  {
    name: 'list_goals', description: 'All goals with ids (active, completed and abandoned).', input: obj({ status: { type: 'string', enum: ['ACTIVE', 'COMPLETED', 'DEPRIORITIZED'] } }),
    run: async (a) => (await dataService.getGoals()).filter((g) => !a.status || g.status === a.status).map(goalOut),
  },
  {
    name: 'create_goal', description: 'Add a goal. priority: A_RACE (the one that leads training; keep to one), B_RACE, or TRAINING_MILESTONE. phases: [{name, focus, weeks, target_ctl?}] laid out ending on target_date.',
    input: obj({
      name: { type: 'string' }, objective_summary: { type: 'string' }, sport_type: { type: 'string' }, target_date: DATE, priority: { type: 'string', enum: ['A_RACE', 'B_RACE', 'TRAINING_MILESTONE'] },
      notes: { type: 'string' }, phases: { type: 'array', items: { type: 'object' } }, milestones: { type: 'array', items: { type: 'object' } },
    }, ['name', 'objective_summary']),
    run: async (a) => {
      const f = goalFields(a);
      const goal = await dataService.addGoal({ id: '', sport_type: 'general', priority: 'B_RACE', status: 'ACTIVE', creator: 'coach', ...f, name: f.name!, objective_summary: f.objective_summary! } as Goal);
      return goalOut(goal);
    },
  },
  {
    name: 'update_goal', description: 'Change a goal: dates, priority, status, notes, phases, milestones (mark one completed to record progress). Pass target_date null to clear the date.',
    input: obj({
      id: { type: 'string' }, name: { type: 'string' }, objective_summary: { type: 'string' }, sport_type: { type: 'string' }, target_date: { type: ['string', 'null'] },
      priority: { type: 'string', enum: ['A_RACE', 'B_RACE', 'TRAINING_MILESTONE'] }, status: { type: 'string', enum: ['ACTIVE', 'COMPLETED', 'DEPRIORITIZED'] },
      notes: { type: 'string' }, phases: { type: 'array', items: { type: 'object' } }, milestones: { type: 'array', items: { type: 'object' } },
    }, ['id']),
    run: async (a) => { const g = await dataService.updateGoal(String(a.id), goalFields(a)); if (!g) throw new Error('No goal with that id.'); return goalOut(g); },
  },
  {
    name: 'complete_goal', description: 'Mark a goal completed with debrief notes.', input: obj({ id: { type: 'string' }, debrief: { type: 'string' } }, ['id', 'debrief']),
    run: async (a) => { const g = await dataService.completeGoal(String(a.id), String(a.debrief)); if (!g) throw new Error('No goal with that id.'); return goalOut(g); },
  },
  {
    name: 'delete_goal', description: 'Permanently delete a goal. Prefer update_goal status DEPRIORITIZED (kept in history, out of planning) unless the athlete asked for deletion.', input: obj({ id: { type: 'string' } }, ['id']),
    run: async (a) => ({ deleted: await dataService.deleteGoal(String(a.id)) }),
  },
  {
    name: 'list_sessions', description: 'Planned sessions between two dates (default: this week and next), with ids and any linked activities.',
    input: obj({ from: DATE, to: DATE, status: { type: 'string', enum: ['PROPOSED', 'ACCEPTED', 'COMPLETED', 'DECLINED'] } }),
    run: async (a) => {
      const today = getLocalDateString();
      const from = isDate(a.from) ? a.from : getWeekStartDate(today);
      const to = isDate(a.to) ? a.to : addDaysToDateOnly(from, 13);
      return (await dataService.getTrainingSessions()).filter((s) => s.session_date >= from && s.session_date <= to && (!a.status || s.status === a.status)).sort((x, y) => x.session_date.localeCompare(y.session_date)).map(briefSession);
    },
  },
  {
    name: 'create_session', description: 'Add a planned session (status ACCEPTED unless you say otherwise, so it shows on the athlete\'s plan). A commute\'s target_tss is raised to the athlete\'s typical commute (get_commute_stats) when set lower; the reply says so in adjusted. State measurable targets in details, and use the bpm and watts from get_zones for any zone named.',
    input: obj({ date: DATE, title: { type: 'string' }, sport: { type: 'string', enum: [...SPORTS] }, minutes: { type: 'number' }, focus: { type: 'string' }, purpose: { type: ['string', 'null'], description: 'What the session is for, written exactly "<goal name>: <weekly contract item name>" (from get_weekly_review contract), so the app can tick the checklist; null to clear' }, details: { type: 'string' }, target_tss: { type: 'number' }, status: { type: 'string', enum: ['PROPOSED', 'ACCEPTED'] } }, ['date', 'title', 'sport', 'minutes', 'details']),
    run: async (a) => {
      const f = sessionFields(a);
      const floor = await commuteFloor(f.title ?? '', f.details ?? '', f.target_tss);
      const [saved] = await dataService.saveTrainingSessions([{ id: '', status: 'ACCEPTED', focus: '', target_tss: Math.round((f.duration_minutes! / 60) * 50), ...f, ...(floor.tss !== undefined ? { target_tss: floor.tss } : {}) } as TrainingSession]);
      return { ...briefSession(saved), ...(floor.note ? { adjusted: floor.note } : {}) };
    },
  },
  {
    name: 'update_session', description: 'Change a planned session (any of date, title, sport, minutes, focus, details, target_tss, status).',
    input: obj({ id: { type: 'string' }, date: DATE, title: { type: 'string' }, sport: { type: 'string', enum: [...SPORTS] }, minutes: { type: 'number' }, focus: { type: 'string' }, purpose: { type: ['string', 'null'], description: 'What the session is for, written exactly "<goal name>: <weekly contract item name>" (from get_weekly_review contract), so the app can tick the checklist; null to clear' }, details: { type: 'string' }, target_tss: { type: 'number' }, status: { type: 'string', enum: ['PROPOSED', 'ACCEPTED', 'DECLINED'] } }, ['id']),
    run: async (a) => {
      const s = await sessionById(String(a.id));
      const next = { ...s, ...sessionFields(a) };
      const floor = next.status === 'COMPLETED' ? {} : await commuteFloor(next.title, next.details ?? '', next.target_tss);
      const [saved] = await dataService.saveTrainingSessions([{ ...next, ...(floor.tss !== undefined ? { target_tss: floor.tss } : {}) }]);
      return { ...briefSession(saved), ...('note' in floor && floor.note ? { adjusted: floor.note } : {}) };
    },
  },
  {
    name: 'delete_session', description: 'Delete a planned session.', input: obj({ id: { type: 'string' } }, ['id']),
    run: async (a) => { await dataService.deleteTrainingSession(String(a.id)); return { deleted: true }; },
  },
  {
    name: 'complete_session', description: 'Mark a session done by linking the activity ids that did it (from list_activities). Optionally save notes on how it went.',
    input: obj({ id: { type: 'string' }, activity_ids: { type: 'array', items: { type: 'string' } }, notes: { type: 'string' }, assessment: { type: 'string', description: 'Your written assessment of the session; shown on the completed session in the app' } }, ['id', 'activity_ids']),
    run: async (a) => {
      const done = await dataService.completeTrainingSession(String(a.id), a.activity_ids.map(String));
      const withNotes = typeof a.notes === 'string' ? await dataService.saveSessionNotes(String(a.id), a.notes) : done;
      const withAssessment = typeof a.assessment === 'string' && a.assessment.trim() ? await dataService.saveSessionAssessment(String(a.id), a.assessment.trim().slice(0, 6000)) : withNotes;
      return briefSession(withAssessment.session);
    },
  },
  {
    name: 'reopen_session', description: 'Undo completing a session.', input: obj({ id: { type: 'string' } }, ['id']),
    run: async (a) => briefSession(await dataService.reopenTrainingSession(String(a.id))),
  },
  {
    name: 'list_activities', description: 'Recent recorded activities with load, knee and effort ratings (null = never rated). Commutes carry the "commute" tag.',
    input: obj({ days: { type: 'number', description: 'Look back this many days (default 14)' }, tag: { type: 'string' }, sport: { type: 'string' } }),
    run: async (a) => {
      const { activities, lp } = await load();
      const from = addDaysToDateOnly(getLocalDateString(), -Math.min(400, Math.max(1, Number(a.days) || 14)));
      return activities.filter((x) => localDay(x) >= from && (!a.tag || x.tags?.includes(a.tag)) && (!a.sport || x.sport_type === a.sport))
        .sort((x, y) => y.start_date.localeCompare(x.start_date)).map((x) => briefActivity(x, lp));
    },
  },
  {
    name: 'get_activity_detail',
    description: 'One activity\'s recorded efforts, from its second-by-second data: each climb (time, gain, grade, avg and normalized power, % of FTP, HR, cadence), best power for 5 s to 60 min, time in each HR zone, sustained efforts, intervals and a coarse timeline; for runs, mile splits and run/walk. Pass from_min and to_min (minutes from the start) for one section\'s stats. Use it to check a session\'s targets were hit.',
    input: obj({ id: { type: 'string' }, from_min: { type: 'number' }, to_min: { type: 'number' } }, ['id']),
    run: async (a) => {
      const [profile, act] = await Promise.all([dataService.getProfile(), dataService.getActivityById(String(a.id))]);
      if (!act) throw new Error(`No activity with id ${a.id}.`);
      const lp = { ftp: profile.ftp, lthr: profile.lthr, weight_kg: profile.weight_kg };
      const pts = act.streams_data;
      const base = briefActivity(act, lp);
      if (!pts || pts.length < 10) return { ...base, detail: null, note: 'No recorded time-series for this activity.' };
      const ftp = profile.ftp || undefined;
      if (a.from_min !== undefined || a.to_min !== undefined) {
        const from = Number(a.from_min ?? 0) * 60;
        const to = a.to_min === undefined ? Number.MAX_SAFE_INTEGER : Number(a.to_min) * 60;
        return { ...base, section: { from_min: a.from_min ?? 0, to_min: a.to_min ?? null, ...selectionStats(pts, from, to, ftp) } };
      }
      const run = act.sport_type === 'running' ? analyzeRun(pts, { lthr: profile.lthr }) : undefined;
      const summary = summarizeStreams(pts, { ftp, lthr: profile.lthr, maxHr: profile.max_hr, ebike: isEbike(act) });
      const curve = powerCurve(pts).filter((c) => [5, 60, 300, 600, 1200, 1800, 3600].includes(c.seconds))
        .map((c) => ({ seconds: c.seconds, watts: c.watts, ...(ftp ? { percent_ftp: Math.round((c.watts / ftp) * 100) } : {}), start_min: round(c.start / 60) }));
      return {
        ...base,
        sample_spacing_seconds: sampleSpacingSeconds(pts),
        climbs: findClimbs(pts, ftp),
        best_power: curve,
        hr_zones_minutes: hrZoneTimes(pts, profile.lthr).map((z) => ({ zone: z.zone, bpm: `${z.min ?? ''}-${z.max ?? ''}`, minutes: round(z.seconds / 60) })),
        ...(run ? { run: { splits: run.splits.map((s) => ({ ...s, pace: formatPace(s.pace_s_per_mi) })), run_walk: run.run_walk ?? null, avg_cadence_spm: run.avg_cadence_spm ?? null } } : {}),
        ...(summary ? { efforts: { sustained: summary.sustained_power_efforts, blocks: summary.block_structure, short_hard: summary.short_hard_efforts, high_hr: summary.high_heart_rate_periods, distribution: summary.power_distribution, ebike_note: summary.ebike_note }, timeline: summary.timeline } : {}),
      };
    },
  },
  {
    name: 'get_commute_stats', description: 'Typical length and load of the athlete\'s commute rides from their history (median and range), to plan commute sessions realistically.',
    input: obj({ days: { type: 'number', description: 'Look back (default 60)' } }),
    run: async (a) => { const { activities, lp } = await load(); return commuteStats(activities, lp, Number(a.days) || 60); },
  },
  {
    name: 'get_running_stats', description: 'Running by week (Monday start): number of runs, minutes, miles, average pace per mile and HR, longest run and highest knee rating, plus each run. Use it to progress the run-walk plan.',
    input: obj({ weeks: { type: 'number', description: 'How many weeks back, including this one (default 8)' } }),
    run: async (a) => { const { activities } = await load(); return runningStats(activities, Math.min(52, Math.max(1, Number(a.weeks) || 8))); },
  },
  {
    name: 'update_activity', description: 'Record how an activity went: knee discomfort 0-10 (use only a rating the athlete gave), RPE 1-10, notes, tags, and your written assessment. Never fill a rating in yourself. sport fixes a wrong type (e.g. a run imported as a hike).',
    input: obj({ id: { type: 'string' }, sport: { type: 'string', enum: [...SPORTS] }, knee: { type: ['integer', 'null'], minimum: 0, maximum: 10 }, rpe: { type: ['integer', 'null'], minimum: 1, maximum: 10 }, notes: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, assessment: { type: 'string', description: 'Your written assessment of how this activity fits the plan and goals; shown in the app\'s activity view' } }, ['id']),
    run: async (a) => {
      const u: Partial<Activity> = {};
      if (a.sport !== undefined) { if (!(SPORTS as readonly string[]).includes(a.sport)) throw new Error(`sport must be one of ${SPORTS.join(', ')}`); u.sport_type = a.sport; }
      if (a.knee !== undefined) u.knee_discomfort_level = a.knee === null ? (null as unknown as undefined) : Number(a.knee);
      if (a.rpe !== undefined) u.perceived_exertion = a.rpe === null ? (null as unknown as undefined) : Number(a.rpe);
      if (typeof a.notes === 'string') u.effort_notes = a.notes;
      if (Array.isArray(a.tags)) u.tags = a.tags.map(String);
      if (typeof a.assessment === 'string' && a.assessment.trim()) { u.coach_assessment = a.assessment.trim().slice(0, 6000); u.coach_assessment_at = new Date().toISOString(); }
      const { lp } = await load();
      return briefActivity(await dataService.updateActivity(String(a.id), u), lp);
    },
  },
  {
    name: 'get_profile', description: 'The athlete profile: FTP, LTHR, max HR, weight, height, birth year, sex and notes.', input: obj({}),
    run: async () => profileOut(await dataService.getProfile()),
  },
  {
    name: 'update_profile', description: 'Update FTP, LTHR, max HR, weight (kg), height (cm), birth year, sex or notes. Only change what the athlete told you or a test showed.',
    input: obj({ ftp: { type: 'number' }, lthr: { type: 'number' }, max_hr: { type: 'number' }, weight_kg: { type: 'number' }, height_cm: { type: 'number' }, birth_year: { type: 'integer' }, sex: { type: 'string', enum: ['male', 'female'] }, notes: { type: 'string' } }),
    run: async (a) => {
      const u: Record<string, unknown> = {};
      for (const k of ['ftp', 'lthr', 'max_hr', 'weight_kg', 'height_cm', 'birth_year'] as const) if (a[k] !== undefined) { const n = Number(a[k]); if (!(n > 0)) throw new Error(`${k} must be positive`); u[k] = n; }
      if (a.sex !== undefined) { if (a.sex !== 'male' && a.sex !== 'female') throw new Error('sex must be male or female'); u.sex = a.sex; }
      if (typeof a.notes === 'string') u.notes = a.notes;
      return profileOut(await dataService.updateProfile(u));
    },
  },
  {
    name: 'get_energy_estimate', description: 'Estimated calories burned per day as a range (resting from Mifflin-St Jeor, everyday movement, and each activity above resting: power-based for rides with power, distance for runs, climbing for hikes, MET ranges otherwise). The same numbers as the Profile page. For fuelling advice, not a target: the weight trend is the measure.',
    input: obj({ days: { type: 'number', description: 'How many days back including today (default 7)' } }),
    run: async (a) => {
      const [p, activities] = await Promise.all([dataService.getProfile(), dataService.getActivities()]);
      const missing = missingForEnergy(p);
      if (missing.length) return { available: false, missing, note: `Set ${missing.join(', ')} with update_profile (from what the athlete told you) or in the app's Settings.` };
      const days = recentEnergy(p, activities, Math.min(60, Math.max(1, Number(a.days) || 7)));
      const n = days.length;
      return { available: true, weight_kg_used: p.weight_kg, per_day_average: { low: Math.round(days.reduce((t, d) => t + d.total.low, 0) / n), high: Math.round(days.reduce((t, d) => t + d.total.high, 0) / n) }, days };
    },
  },
  {
    name: 'sync_intervals', description: 'Pull new activities from intervals.icu into the log (the key saved in the app is used). Returns counts.',
    input: obj({ days: { type: 'number', description: 'Look back this many days (default 7)' } }),
    run: async (a) => {
      const settings = await dataService.getIntegrationSettings();
      if (!settings?.intervals_api_key) throw new Error('No intervals.icu key is saved on the account: add it in the app.');
      const r = await syncFromIntervals({ apiKey: settings.intervals_api_key, oldest: addDaysToDateOnly(getLocalDateString(), -(Number(a.days) || 7)) });
      return { listed: r.listed, imported: r.imported.map((x) => ({ id: x.id, date: localDay(x), title: x.title })), updated: r.updated.length, already_have: r.alreadyHave, failed: r.failed };
    },
  },
  {
    name: 'set_goal_metrics',
    description: 'Replace a goal\'s tracked metrics (its weekly contract). Each metric: { name, why, kind, target, target_date, ... }. kinds: weekly_sessions (count per week; sports?, min_minutes?, min_tss? to count only strength sessions, long rides or quality bike sessions), days_since_flare (days without a knee flare, counted from the last activity rated knee>0 or tagged "knee-flare"), weekly_volume and long_effort (measure hours|miles|vert_ft|tss; sports?), best_power (duration_seconds 300|1200|3600), fitness_ctl, plan_adherence. Progress is measured from the value today. Pass an empty list to clear.',
    input: obj({ id: { type: 'string' }, metrics: { type: 'array', items: { type: 'object' } } }, ['id', 'metrics']),
    run: async (a) => {
      const goal = (await dataService.getGoals()).find((g) => g.id === a.id);
      if (!goal) throw new Error('No goal with that id.');
      const kinds = ['weekly_volume', 'long_effort', 'best_power', 'fitness_ctl', 'plan_adherence', 'weekly_sessions', 'days_since_flare'];
      const raw: TrackingMetric[] = (a.metrics as Args[]).map((m, i) => {
        if (!kinds.includes(m.kind)) throw new Error(`metric ${i + 1}: kind must be one of ${kinds.join(', ')}`);
        if (!(typeof m.name === 'string' && m.name.trim())) throw new Error(`metric ${i + 1}: name is required`);
        if (!(typeof m.target === 'number' && m.target > 0)) throw new Error(`metric ${i + 1}: target must be a positive number`);
        if (!isDate(m.target_date)) throw new Error(`metric ${i + 1}: target_date must be YYYY-MM-DD`);
        if ((m.kind === 'weekly_volume' || m.kind === 'long_effort') && !['hours', 'miles', 'vert_ft', 'tss'].includes(m.measure)) throw new Error(`metric ${i + 1}: measure is required`);
        if (m.kind === 'best_power' && ![300, 1200, 3600].includes(m.duration_seconds)) throw new Error(`metric ${i + 1}: duration_seconds must be 300, 1200 or 3600`);
        const sports = Array.isArray(m.sports) ? m.sports.filter((x: string) => (SPORTS as readonly string[]).includes(x)) : [];
        const metric: TrackingMetric = {
          id: '', name: m.name.trim().slice(0, 80), why: String(m.why ?? '').slice(0, 220), kind: m.kind, target: m.target, target_date: m.target_date,
          ...(m.measure ? { measure: m.measure } : {}), ...(sports.length ? { sports } : {}), ...(m.duration_seconds ? { duration_seconds: m.duration_seconds } : {}),
          ...(m.min_minutes ? { min_minutes: Number(m.min_minutes) } : {}), ...(m.min_tss ? { min_tss: Number(m.min_tss) } : {}),
        };
        metric.id = stableId(goal.id, metric);
        return metric;
      });
      if (new Set(raw.map((m) => m.id)).size !== raw.length) throw new Error('Two metrics measure the same thing; merge them.');
      const { activities, profile, pmc, lp } = await load();
      const sessions = await dataService.getTrainingSessions();
      const ctx: MetricContext = { activities, sessions, pmc, profile, loadProfile: lp, today: getLocalDateString() };
      const metrics = withBaselines(raw, ctx);
      const { synced } = await dataService.saveGoalMetrics(goal.id, metrics);
      return { goal: goal.name, synced, metrics: metrics.map((m) => ({ id: m.id, name: m.name, kind: m.kind, target: m.target, unit: metricUnit(m), start_value: m.start_value, target_date: m.target_date })) };
    },
  },
  {
    name: 'get_weekly_review',
    description: 'Review one finished week against the goals, computed by software: actual TSS (all activities; ebike_tss is the e-bike part) and CTL, sessions planned and completed (planned_tss includes planned_ebike_tss), each goal\'s weekly-contract metrics (value that week vs target; contract metrics never count e-bike rides, so a TSS contract is actual.tss minus ebike_tss for its sports, not a mismatch; a target whose target_date is after the week is a destination, so hit is null and heading compares with the week before), knee flares and days since the last one, CTL against the phase path, and milestones due or overdue. Use it to decide whether to repeat, hold or adjust the next week; a miss changes the next week and is never made up.',
    input: obj({ week_start: { ...DATE, description: 'Monday of the week; default is last week' } }),
    run: async (a) => {
      const today = getLocalDateString();
      const start = isDate(a.week_start) ? a.week_start : addDaysToDateOnly(getWeekStartDate(today), -7);
      const end = addDaysToDateOnly(start, 6);
      const asOf = end > today ? today : end;
      const { activities, profile, pmc, lp } = await load();
      const [goals, sessions] = await Promise.all([dataService.getGoals(), dataService.getTrainingSessions()]);
      const ctx: MetricContext = { activities, sessions, pmc, profile, loadProfile: lp, today };
      const day = localDay;
      const inWeek = activities.filter((x) => day(x) >= start && day(x) <= end);
      const planned = sessions.filter((x) => x.session_date >= start && x.session_date <= end && x.status !== 'DECLINED');
      const ctlAt = (d: string) => { let v: number | undefined; for (const p of pmc) { if (p.date <= d) v = p.ctl; else break; } return v; };
      const flares = inWeek.filter(isKneeFlare).map((x) => ({ date: day(x), title: x.title }));
      return {
        week: { start, end, finished: end < today },
        actual: { activities: inWeek.length, tss: Math.round(inWeek.reduce((t, x) => t + resolveTss(x, lp).tss, 0)), ebike_tss: Math.round(inWeek.filter(isEbike).reduce((t, x) => t + resolveTss(x, lp).tss, 0)), ctl_start: round(ctlAt(addDaysToDateOnly(start, -1)) ?? 0), ctl_end: round(ctlAt(asOf) ?? 0) },
        sessions: { planned: planned.length, completed: planned.filter((x) => x.status === 'COMPLETED').length, planned_tss: planned.reduce((t, x) => t + (x.target_tss ?? 0), 0), planned_ebike_tss: planned.filter((x) => /e-?bike/i.test(x.title)).reduce((t, x) => t + (x.target_tss ?? 0), 0), not_done: planned.filter((x) => x.status !== 'COMPLETED').map((x) => ({ date: x.session_date, title: x.title })) },
        knee_flares: flares,
        goals: goals.filter((g) => g.status === 'ACTIVE').map((g) => {
          const p = goalProgress(g, pmc, today);
          return {
            id: g.id, name: g.name,
            phase_ctl: { ctl_now: p.actualCtl && round(p.actualCtl), ctl_expected: p.expectedCtl && round(p.expectedCtl), next_target: p.nextTarget ?? null, status: p.status },
            contract: (g.tracking_metrics ?? []).map((m) => {
              const v = metricValueAt(m, asOf, ctx);
              const before = metricValueAt(m, addDaysToDateOnly(asOf, -7), ctx);
              const e = evaluateMetric(m, ctx);
              const due = !m.target_date || m.target_date <= end;
              return {
                name: m.name, value_that_week: v === undefined ? null : round(v), value_week_before: before === undefined ? null : round(before),
                target: m.target, target_date: m.target_date ?? null, unit: metricUnit(m), counts: `${m.sports?.length ? m.sports.join(', ') : 'all sports'}, e-bike rides never count`,
                // Before its date a target is where the athlete is heading, not a weekly bar: judge the direction, not a miss
                hit: !due || v === undefined ? null : v >= m.target, heading: due ? null : v === undefined || before === undefined ? null : v > before ? 'up' : v < before ? 'down' : 'flat',
                trend: e.status,
              };
            }),
            milestones_due: (g.milestones ?? []).filter((m) => !m.completed && m.target_date && m.target_date <= addDaysToDateOnly(today, 14)).map((m) => ({ title: m.title, target_date: m.target_date, overdue: m.target_date! < today })),
          };
        }),
      };
    },
  },
];

const byName = new Map(tools.map((t) => [t.name, t]));

const authorized = (header: string | undefined, token: string) => {
  const given = Buffer.from((header ?? '').replace(/^Bearer\s+/i, ''));
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
};

type Rpc = { jsonrpc: '2.0'; id?: number | string | null; method: string; params?: any };

async function handle(msg: Rpc): Promise<unknown | undefined> {
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: msg.id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: msg.id ?? null, error: { code, message } });
  if (msg.id === undefined) return undefined; // a notification: no reply
  switch (msg.method) {
    case 'initialize':
      return reply({ protocolVersion: msg.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'summit', version: '1.0.0' } });
    case 'ping': return reply({});
    case 'tools/list':
      return reply({ tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.input })) });
    case 'tools/call': {
      const tool = byName.get(String(msg.params?.name));
      if (!tool) return fail(-32602, `Unknown tool: ${msg.params?.name}`);
      try {
        await signIn();
        const result = await tool.run(msg.params?.arguments ?? {});
        return reply({ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] });
      } catch (err) {
        // Tool failures are results the model can read, not protocol errors
        return reply({ isError: true, content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }] });
      }
    }
    default: return fail(-32601, `Method not found: ${msg.method}`);
  }
}

/** Handles POST /mcp. Returns false when the request is not for the MCP. */
export async function mcpRequest(
  req: { method?: string; url?: string; headers: Record<string, string | string[] | undefined>; on: (e: string, f: (c?: Buffer) => void) => void },
  send: (code: number, body: unknown) => void,
  token: string,
): Promise<boolean> {
  if (req.url !== '/mcp') return false;
  if (!token) { send(503, { error: 'The MCP is off: set MCP_TOKEN.' }); return true; }
  if (req.method !== 'POST') { send(405, { error: 'POST only.' }); return true; }
  if (!authorized(req.headers.authorization as string | undefined, token)) { send(401, { error: 'Unauthorized.' }); return true; }
  let raw = '';
  await new Promise<void>((resolve) => { req.on('data', (c) => { raw += c; }); req.on('end', () => resolve()); });
  let body: Rpc | Rpc[];
  try { body = JSON.parse(raw); } catch { send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return true; }
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map(handle))).filter((x) => x !== undefined);
    if (out.length) send(200, out); else send(202, {});
  } else {
    const out = await handle(body);
    if (out === undefined) send(202, {}); else send(200, out);
  }
  return true;
}

export const toolNames = () => tools.map((t) => t.name);
