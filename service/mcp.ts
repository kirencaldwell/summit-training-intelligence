import { timingSafeEqual } from 'node:crypto';
import { goalConflicts } from '../src/lib/goalConflicts';
import { syncFromIntervals } from '../src/lib/intervals';
import { assessReadiness } from '../src/lib/morningCheck';
import { readSnapshots, refreshReadiness, snapshotFor } from '../src/lib/readiness';
import { syncMorningState } from '../src/lib/sharedState';
import { dataService } from '../src/lib/supabase';
import { goalProgress } from '../src/lib/trainingLog';
import { calculatePMC, resolveTss } from '../src/lib/trainingMath';
import { addDaysToDateOnly, getLocalDateString, getWeekStartDate } from '../src/lib/trainingSessions';
import { buildWeekBudget, defaultCheckIn, readDayNote, type CheckIn } from '../src/lib/weekBudget';
import { athleteZones } from '../src/lib/zones';
import type { Activity, Goal, TrainingSession } from '../src/types';
import { signIn } from './job';
import { trainingSummary } from './summary';

/**
 * The Summit MCP: the coach's tools for a Claude Code session. The dashboard reads the same account, so whatever is
 * written here shows in the app. Numbers (load budget, zones, readiness, conflicts) are software; the model phrases them
 * and chooses sessions. It speaks MCP's streamable HTTP in its simplest form: one JSON reply per POST, no streaming.
 */

const SPORTS = ['cycling', 'zwift', 'skimo', 'backcountry_skiing', 'resort_skiing', 'scrambling', 'weighted_hiking', 'workout'] as const;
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
  id: s.id, date: s.session_date, title: s.title, sport: s.sport_type, minutes: s.duration_minutes, focus: s.focus, details: s.details,
  target_tss: s.target_tss ?? null, status: s.status, linked_activity_ids: s.completed_activity_ids ?? [], completion_notes: s.completion_notes ?? null,
});

const briefActivity = (a: Activity, lp: { ftp?: number; lthr?: number; weight_kg?: number }) => ({
  id: a.id, date: a.start_date.slice(0, 10), title: a.title, sport: a.sport_type,
  minutes: Math.round((a.moving_time_seconds || a.duration_seconds) / 60), km: round(a.distance_meters / 1000), climb_m: Math.round(a.total_elevation_gain_m),
  avg_hr: a.avg_hr ?? null, avg_power: a.avg_power ?? null, normalized_power: a.normalized_power ?? null, tss: Math.round(resolveTss(a, lp).tss),
  // null means "never rated": a missing rating is not a rating of zero
  knee: a.knee_discomfort_level ?? null, rpe: a.perceived_exertion ?? null, tags: a.tags ?? [], notes: a.effort_notes ?? null,
});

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
    name: 'create_session', description: 'Add a planned session (status ACCEPTED unless you say otherwise, so it shows on the athlete\'s plan). State measurable targets in details, and use the bpm and watts from get_zones for any zone named.',
    input: obj({ date: DATE, title: { type: 'string' }, sport: { type: 'string', enum: [...SPORTS] }, minutes: { type: 'number' }, focus: { type: 'string' }, details: { type: 'string' }, target_tss: { type: 'number' }, status: { type: 'string', enum: ['PROPOSED', 'ACCEPTED'] } }, ['date', 'title', 'sport', 'minutes', 'details']),
    run: async (a) => {
      const f = sessionFields(a);
      const [saved] = await dataService.saveTrainingSessions([{ id: '', status: 'ACCEPTED', focus: '', target_tss: Math.round((f.duration_minutes! / 60) * 50), ...f } as TrainingSession]);
      return briefSession(saved);
    },
  },
  {
    name: 'update_session', description: 'Change a planned session (any of date, title, sport, minutes, focus, details, target_tss, status).',
    input: obj({ id: { type: 'string' }, date: DATE, title: { type: 'string' }, sport: { type: 'string', enum: [...SPORTS] }, minutes: { type: 'number' }, focus: { type: 'string' }, details: { type: 'string' }, target_tss: { type: 'number' }, status: { type: 'string', enum: ['PROPOSED', 'ACCEPTED', 'DECLINED'] } }, ['id']),
    run: async (a) => { const s = await sessionById(String(a.id)); const [saved] = await dataService.saveTrainingSessions([{ ...s, ...sessionFields(a) }]); return briefSession(saved); },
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
      return activities.filter((x) => x.start_date.slice(0, 10) >= from && (!a.tag || x.tags?.includes(a.tag)) && (!a.sport || x.sport_type === a.sport))
        .sort((x, y) => y.start_date.localeCompare(x.start_date)).map((x) => briefActivity(x, lp));
    },
  },
  {
    name: 'get_commute_stats', description: 'Typical length and load of the athlete\'s commute rides from their history (median and range), to plan commute sessions realistically.',
    input: obj({ days: { type: 'number', description: 'Look back (default 60)' } }),
    run: async (a) => {
      const { activities, lp } = await load();
      const from = addDaysToDateOnly(getLocalDateString(), -(Number(a.days) || 60));
      const tagged = (x: Activity) => Boolean(x.tags?.includes('commute')) || /commut/i.test(x.title);
      // Commutes are rarely tagged: without a tag, a short weekday cycling ride is taken to be one
      const guess = (x: Activity) => x.sport_type === 'cycling' && ![0, 6].includes(new Date(x.start_date).getUTCDay()) && (x.moving_time_seconds || x.duration_seconds) >= 15 * 60 && (x.moving_time_seconds || x.duration_seconds) <= 60 * 60;
      const inRange = activities.filter((x) => x.start_date.slice(0, 10) >= from);
      const anyTagged = inRange.some(tagged);
      const rows = inRange.filter((x) => (anyTagged ? tagged(x) : guess(x)))
        .map((x) => ({ minutes: (x.moving_time_seconds || x.duration_seconds) / 60, tss: resolveTss(x, lp).tss, ebike: Boolean(x.tags?.some((t) => /e-?bike/i.test(t))) || /e-?bike/i.test(x.title) }));
      const med = (xs: number[]) => { const s = [...xs].sort((p, q) => p - q); return s.length ? round(s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };
      const stat = (r: typeof rows) => ({ count: r.length, median_minutes: med(r.map((x) => x.minutes)), median_tss: med(r.map((x) => x.tss)), max_tss: r.length ? Math.round(Math.max(...r.map((x) => x.tss))) : null });
      return { since: from, basis: anyTagged ? 'rides tagged or titled commute' : 'no rides are tagged commute, so short weekday cycling rides (15-60 min) were counted; tag commutes with update_activity to make this exact', all: stat(rows), road: stat(rows.filter((r) => !r.ebike)), ebike: stat(rows.filter((r) => r.ebike)) };
    },
  },
  {
    name: 'update_activity', description: 'Record how an activity went: knee discomfort 0-10 (use only a rating the athlete gave), RPE 1-10, notes, tags, and your written assessment. Never fill a rating in yourself.',
    input: obj({ id: { type: 'string' }, knee: { type: ['integer', 'null'], minimum: 0, maximum: 10 }, rpe: { type: ['integer', 'null'], minimum: 1, maximum: 10 }, notes: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, assessment: { type: 'string', description: 'Your written assessment of how this activity fits the plan and goals; shown in the app\'s activity view' } }, ['id']),
    run: async (a) => {
      const u: Partial<Activity> = {};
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
    name: 'get_profile', description: 'The athlete profile: FTP, LTHR, max HR, weight and notes.', input: obj({}),
    run: async () => { const p = await dataService.getProfile(); return { ftp: p.ftp, lthr: p.lthr, max_hr: p.max_hr, weight_kg: p.weight_kg, notes: p.notes ?? null }; },
  },
  {
    name: 'update_profile', description: 'Update FTP, LTHR, max HR, weight (kg) or notes. Only change what the athlete told you or a test showed.',
    input: obj({ ftp: { type: 'number' }, lthr: { type: 'number' }, max_hr: { type: 'number' }, weight_kg: { type: 'number' }, notes: { type: 'string' } }),
    run: async (a) => {
      const u: Record<string, unknown> = {};
      for (const k of ['ftp', 'lthr', 'max_hr', 'weight_kg'] as const) if (a[k] !== undefined) { const n = Number(a[k]); if (!(n > 0)) throw new Error(`${k} must be positive`); u[k] = n; }
      if (typeof a.notes === 'string') u.notes = a.notes;
      const p = await dataService.updateProfile(u);
      return { ftp: p.ftp, lthr: p.lthr, max_hr: p.max_hr, weight_kg: p.weight_kg, notes: p.notes ?? null };
    },
  },
  {
    name: 'sync_intervals', description: 'Pull new activities from intervals.icu into the log (the key saved in the app is used). Returns counts.',
    input: obj({ days: { type: 'number', description: 'Look back this many days (default 7)' } }),
    run: async (a) => {
      const settings = await dataService.getIntegrationSettings();
      if (!settings?.intervals_api_key) throw new Error('No intervals.icu key is saved on the account: add it in the app.');
      const r = await syncFromIntervals({ apiKey: settings.intervals_api_key, oldest: addDaysToDateOnly(getLocalDateString(), -(Number(a.days) || 7)) });
      return { listed: r.listed, imported: r.imported.map((x) => ({ id: x.id, date: x.start_date.slice(0, 10), title: x.title })), updated: r.updated.length, already_have: r.alreadyHave, failed: r.failed };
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
