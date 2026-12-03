import type { MunterParams } from '../munter';
import type { Activity, AthleteProfile, Goal, SessionScore, TrainingSession } from '../../types';
import { dataService } from '../supabase';
import { calculatePMC, calculatePowerReadiness, resolveTss, tssFromIntensity } from '../trainingMath';
import { CoachApiError, coachRequestExtras, readCoachError } from '../coachSettings';
import { isEbike } from '../tags';
import { evaluatePlanChecks, parsePlanChecks, type PlanCheck } from '../planChecks';
import { buildWeekSummaries, goalProgress } from '../trainingLog';
import { scoreSession } from '../sessionScore';
import { memoryForAI } from '../coachMemory';
import { parseConsiderations, validateEdit, type MorningRecord, type ProposedEdit, type ReadinessAssessment } from '../morningCheck';
import type { ReadinessFacts } from '../readiness';
import { parseWorkout, storeWorkout, type StructuredWorkout } from '../workoutStructure';
import { exercisesForAthlete, parseGymPlan, readGymAuth, type GymPlan } from '../corosGym';
import { validateCorosArgs } from '../corosWorkout';
import type { CorosTool } from '../coros';
import { buildProgressContext } from './progressContext';
import { kgToLb, kmToMi, mToFt, roundTo } from '../units';
import {
  addDaysToDateOnly,
  getLocalDateString,
} from '../trainingSessions';

// The athlete works in imperial units. Data is stored metric, so everything sent to the model
// is converted here and named with its unit; the model's proposals are converted back below.
/** POST to /api/coach with the active provider's settings (Gemini via the server key, or the athlete's own Claude key). */
/** What the server says it actually gave the coach for a chat question (the filtered context), when it reports it. */
export interface CoachContextInfo {
  filter?: unknown;
  sections: string[];
  activities?: { total_matching: number; sent: number; items: { date: string; title: string; sport_type: string }[] };
  sessions_sent?: number;
}

async function postCoachRaw(body: Record<string, unknown>): Promise<{ text: string; contextInfo?: CoachContextInfo }> {
  const extras = coachRequestExtras();
  const res = await fetch('/api/coach', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extras.headers },
    // logPayloads: the server returns the full prompt and reply so they can be stored in the athlete's own llm_usage table
    body: JSON.stringify({ ...body, ...extras.body, logPayloads: true }),
  });
  if (!res.ok) throw await readCoachError(res);
  const { text, context_info, usage } = await res.json();
  if (Array.isArray(usage)) void dataService.logLlmUsage(usage);
  return { text: text ?? '', contextInfo: context_info };
}

async function postCoach(body: Record<string, unknown>): Promise<string> {
  return (await postCoachRaw(body)).text;
}

// Plan checks are generated once per planned session (a cheap model reads the plan text) and kept on this device
const PLAN_CHECKS_CACHE_KEY = 'summit_plan_checks_v2';
const PLAN_CHECKS_CACHE_MAX = 150;

function planTextHash(s: TrainingSession): string {
  const text = [s.title, s.focus, s.details, s.duration_minutes, s.target_tss ?? ''].join('\u0001');
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return `${h.toString(36)}.${text.length}`;
}

function readPlanChecksCache(): Record<string, PlanCheck[]> {
  try {
    const parsed = JSON.parse(localStorage.getItem(PLAN_CHECKS_CACHE_KEY) ?? '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}

/** The measurable checks for one planned session: from this device's cache, else asked of the cheap model. */
async function planChecksFor(session: TrainingSession, ftp?: number): Promise<PlanCheck[]> {
  const key = planTextHash(session);
  const cache = readPlanChecksCache();
  if (Array.isArray(cache[key])) return parsePlanChecks(cache[key]);   // re-validated: the cache is only data too
  const text = await postCoach({
    mode: 'plan_checks',
    message: 'List the measurable checks for this planned session.',
    context: {
      title: session.title, focus: session.focus, details: session.details,
      duration_minutes: session.duration_minutes, target_tss: session.target_tss, athlete_ftp_watts: ftp || undefined,
    },
  });
  const checks = parsePlanChecks(text);
  try {
    const entries = Object.entries({ ...cache, [key]: checks });
    localStorage.setItem(PLAN_CHECKS_CACHE_KEY, JSON.stringify(Object.fromEntries(entries.slice(-PLAN_CHECKS_CACHE_MAX))));
  } catch { /* storage full or unavailable: ask again next time */ }
  return checks;
}

const kmToMiRounded = (km?: number) => (km ? roundTo(kmToMi(km), 1) : undefined);
const mToFtRounded = (m?: number) => (m ? Math.round(mToFt(m)) : undefined);

function goalForAI(goal?: Goal) {
  if (!goal) return goal;
  const { target_distance_km, target_elevation_m, ...rest } = goal;
  return {
    ...rest,
    target_distance_mi: kmToMiRounded(target_distance_km),
    target_elevation_ft: mToFtRounded(target_elevation_m),
  };
}

function profileForAI(profile: AthleteProfile | null) {
  if (!profile) return profile;
  const { weight_kg, ...rest } = profile;
  return { ...rest, weight_lb: weight_kg ? roundTo(kgToLb(weight_kg), 1) : null };
}

/** Imperial distance / climb / load fields for an activity. */
function activityUnitsForAI(a: Activity) {
  return {
    distance_mi: roundTo(kmToMi(a.distance_meters / 1000), 1),
    elevation_gain_ft: Math.round(mToFt(a.total_elevation_gain_m)),
  };
}

/** Travel rates for hiking/skiing: climbing and descending measured separately, because the whole-activity VAM is diluted by descents and stops. */
function travelRatesForAI(m: MunterParams | undefined) {
  if (!m) return undefined;
  const ft = (v?: number) => (v !== undefined ? Math.round(mToFt(v)) : undefined);
  return {
    climbing_rate_ft_per_hour: ft(m.ascent_mh),
    climbing_rate_incl_breaks_ft_per_hour: ft(m.ascent_mh_with_breaks),
    best_30min_climb_ft_per_hour: ft(m.best_30min_climb_mh),
    descending_rate_ft_per_hour: ft(m.descent_mh),
    flat_speed_mph: m.flat_kmh !== undefined ? roundTo(kmToMi(m.flat_kmh), 1) : undefined,
    minutes_climbing: Math.round(m.up_minutes),
    minutes_stopped: m.stopped_minutes !== undefined ? Math.round(m.stopped_minutes) : undefined,
  };
}

// ---------------------------------------------------------------------------
// Local data tools — gather context to send to the server-side Gemini proxy
// ---------------------------------------------------------------------------

async function gatherAthleteContext(focusGoalId?: string) {
  const [profileRes, activitiesRes, goalsRes, sessionsRes] = await Promise.allSettled([
    dataService.getProfile(),
    dataService.getActivities(),
    dataService.getGoals(),
    dataService.getTrainingSessions(),
  ]);

  const profile: AthleteProfile | null = profileRes.status === 'fulfilled' ? profileRes.value : null;

  const activities: Activity[] = activitiesRes.status === 'fulfilled' ? activitiesRes.value : [];
  const goals: Goal[] = goalsRes.status === 'fulfilled' ? goalsRes.value : [];
  const trainingSessions: TrainingSession[] = sessionsRes.status === 'fulfilled' ? sessionsRes.value : [];

  const loadProfile = profile ? { ftp: profile.ftp, lthr: profile.lthr, weight_kg: profile.weight_kg } : undefined;
  const pmcData = calculatePMC(activities, 30, loadProfile);
  const latestPmc = pmcData[pmcData.length - 1] || { ctl: 0, atl: 0, tsb: 0, tss: 0 };

  let formCategory = 'Optimal Training Window';
  if (latestPmc.tsb < -20) formCategory = 'High Fatigue Warning (Risk of Overreaching)';
  else if (latestPmc.tsb > 15) formCategory = 'Fresh & Tapered (Race Ready)';
  else if (latestPmc.tsb < -10) formCategory = 'Productive Overload Zone';

  const statusData = {
    profile: profileForAI(profile),
    pmc: { ...latestPmc, formCategory },
    // The nearest active goal (not just whichever was added first)
    nextGoal: goalForAI(goals.filter((g) => g.status === 'ACTIVE').sort((a, b) => (a.target_date ?? '9999').localeCompare(b.target_date ?? '9999'))[0] ?? goals[0]),
  };

  const recentActivities = activities.slice(0, 8).map(a => ({
    id: a.id,
    title: a.title,
    sport_type: a.sport_type,
    start_date: a.start_date,
    // The athlete's local day: the UTC start_date puts an evening activity on the next day
    date: getLocalDateString(new Date(a.start_date)),
    duration_minutes: Math.round(a.duration_seconds / 60),
    moving_time_minutes: Math.round((a.moving_time_seconds || a.duration_seconds) / 60),
    ...activityUnitsForAI(a),
    normalized_power: a.normalized_power,
    intensity_factor: a.intensity_factor,
    tss: Math.round(resolveTss(a, loadProfile).tss),
    tss_source: resolveTss(a, loadProfile).source,
    avg_hr: a.avg_hr,
    knee_discomfort_level: a.knee_discomfort_level,
  }));

  // A goal under discussion takes the place of the default priority goal in the readiness numbers
  const goal = (focusGoalId && goals.find(g => g.id === focusGoalId)) || goals.find(g => g.status === 'ACTIVE') || goals[0];
  // Same basis as the dashboard: best 20m power in the last 90 days, e-bike rides excluded
  const readiness = calculatePowerReadiness(activities, goal?.target_power_watts || 0, profile?.weight_kg || undefined);
  const power20m = readiness?.bestWatts || 0;
  const targetW = goal?.target_power_watts || 0;

  const daysRemaining =
    goal?.target_date
      ? Math.max(
          0,
          Math.ceil(
            (new Date(goal.target_date).getTime() - new Date().getTime()) / (1000 * 3600 * 24)
          )
        )
      : null;

  const readinessScorePct = readiness?.pct ?? null;
  const coachingAdvice =
    readinessScorePct === null
      ? null
      : readinessScorePct < 92
      ? 'Target 2x20m sweetspot/threshold efforts to lift 20m power closer to target.'
      : 'Power target is within reach! Prioritize event-specific simulation and injury management.';

  const milestoneData = { goal: goalForAI(goal), daysRemaining, powerCurve20m: power20m || null, powerCurve20mWindowDays: readiness?.windowDays ?? null, targetPowerWatts: targetW || null, readinessScorePct, coachingAdvice };

  // Full (compact) dataset — the server filters this down to what the question needs
  const munterParams = await dataService.getMunterParams().catch(() => ({} as Record<string, MunterParams>));
  const allActivities = activities.map(a => ({
    id: a.id,
    title: a.title,
    sport_type: a.sport_type,
    start_date: a.start_date,
    date: getLocalDateString(new Date(a.start_date)),
    duration_minutes: Math.round(a.duration_seconds / 60),
    moving_time_minutes: Math.round((a.moving_time_seconds || a.duration_seconds) / 60),
    ...activityUnitsForAI(a),
    avg_power: a.avg_power,
    normalized_power: a.normalized_power,
    intensity_factor: a.intensity_factor,
    tss: Math.round(resolveTss(a, loadProfile).tss),
    tss_source: resolveTss(a, loadProfile).source,
    avg_hr: a.avg_hr,
    max_hr: a.max_hr,
    avg_vam_ft_per_hour: mToFtRounded(a.avg_vam_mh),
    travel_rates_while_moving: travelRatesForAI(munterParams[a.id]),
    pack_weight_lb: a.pack_weight_kg ? roundTo(kgToLb(a.pack_weight_kg), 1) : undefined,
    perceived_exertion: a.perceived_exertion,
    knee_discomfort_level: a.knee_discomfort_level,
    gear_notes: a.gear_notes,
    tags: a.tags,
    ebike_motor_assist: isEbike(a) || undefined,
  }));

  const focusGoal = focusGoalId && goal?.id === focusGoalId ? goalForAI(goal) : undefined;

  // Plan vs execution over the last weeks, and each active goal's progress against its plan, for weekly planning
  const longPmc = calculatePMC(activities, 400, loadProfile);
  const trainingLog = buildWeekSummaries(trainingSessions, activities, longPmc, loadProfile).slice(0, 4).map((w) => ({
    week: `${w.weekStart} to ${w.weekEnd}${w.isCurrent ? ' (current, in progress)' : ''}`,
    planned_sessions: w.planned.map((s) => ({ date: s.session_date, title: s.title, sport_type: s.sport_type, duration_minutes: s.duration_minutes, target_tss: s.target_tss, done: s.status === 'COMPLETED' })),
    missed: w.missed.length,
    planned_tss: w.plannedTss,
    actual_tss: w.actualTss,
    planned_hours: roundTo(w.plannedMinutes / 60, 1),
    actual_hours: roundTo(w.actualMinutes / 60, 1),
    unplanned_activities: w.unplanned.map((a) => ({ date: getLocalDateString(new Date(a.start_date)), title: a.title, sport_type: a.sport_type })),
    ctl_start: w.ctlStart !== undefined ? roundTo(w.ctlStart, 1) : null,
    ctl_end: w.ctlEnd !== undefined ? roundTo(w.ctlEnd, 1) : null,
  }));
  const goalProgressData = goals.filter((g) => g.status === 'ACTIVE').map((g) => {
    const p = goalProgress(g, longPmc);
    return {
      goal: g.name,
      status: p.status,
      ctl_now: p.actualCtl !== undefined ? roundTo(p.actualCtl, 1) : null,
      ctl_expected_by_plan_today: p.expectedCtl !== undefined ? roundTo(p.expectedCtl, 1) : null,
      next_target: p.nextTarget ?? null,
      ctl_gain_needed_per_week: p.neededRampPerWeek !== undefined ? roundTo(p.neededRampPerWeek, 1) : null,
      ctl_gain_per_week_last_4_weeks: p.recentRampPerWeek !== undefined ? roundTo(p.recentRampPerWeek, 1) : null,
    };
  });

  const progress = buildProgressContext(profile, activities, goals, trainingSessions, new Date(), munterParams);

  return { statusData, recentActivities, milestoneData, trainingSessions, allActivities, goals: goals.map(goalForAI), focusGoal, trainingLog, goalProgressData, progress, hasPowerTarget: targetW > 0 };
}

// ---------------------------------------------------------------------------
// Gemini-powered Coach Engine (proxied through /api/coach serverless function)
// ---------------------------------------------------------------------------

class GeminiCoachEngine {
  /**
   * The morning check's one AI call: today's session, eased to fit how recovered the athlete is. Software has already decided
   * an easier session is warranted and how far it may go; the reply is validated so it can only make the session lighter.
   * Returns null when the coach thinks the session should stand.
   */
  public async proposeMorningEdit(session: TrainingSession, facts: ReadinessFacts, assessment: ReadinessAssessment): Promise<ProposedEdit | null> {
    if (assessment.level !== 'low' && assessment.level !== 'poor') return null;
    const { statusData, trainingSessions, trainingLog, progress } = await gatherAthleteContext();
    const p: any = statusData?.profile ?? {};
    const text = await postCoach({
      mode: 'morning_adjust',
      message: 'Decide whether to ease today\'s session, and write the easier version if so.',
      context: {
        today: getLocalDateString(),
        planned_session: { title: session.title, sport_type: session.sport_type, duration_minutes: session.duration_minutes, target_tss: session.target_tss, focus: session.focus, details: session.details },
        readiness: { level: assessment.level, reasons: assessment.reasons, figures: facts },
        training_load: { ctl: statusData?.pmc?.ctl, atl: statusData?.pmc?.atl, form_tsb: statusData?.pmc?.tsb },
        athlete: { ftp: p.ftp, lthr: p.lthr, notes: p.notes, injury_notes: p.injury_notes?.length ? p.injury_notes : undefined },
        other_sessions_this_week: (trainingSessions ?? [])
          .filter((s: TrainingSession) => s.id !== session.id && s.week_start_date === session.week_start_date && (s.status === 'ACCEPTED' || s.status === 'COMPLETED'))
          .map((s: TrainingSession) => ({ date: s.session_date, title: s.title, duration_minutes: s.duration_minutes, target_tss: s.target_tss, status: s.status })),
        last_weeks: (trainingLog ?? []).slice(0, 2).map((w: any) => ({ week: w.week, planned_tss: w.planned_tss, actual_tss: w.actual_tss })),
        goals: (progress?.goal_progress ?? []).map((g: any) => ({ goal: g.goal, target_date: g.target_date, status_against_plan: g.status_against_plan })),
        coach_memory: memoryForAI(await dataService.getCoachMemory()),
      },
    });
    return validateEdit(session, text, assessment.level);
  }

  /** What to keep in mind about today's training, for the morning notification. Text only: nothing is changed. */
  public async morningConsiderations(today: string, today_readiness?: { level: string; reasons: string[]; figures: ReadinessFacts }, changes: MorningRecord[] = []): Promise<string[]> {
    const { statusData, trainingSessions, progress } = await gatherAthleteContext();
    const activities = await dataService.getActivities();
    const p: any = statusData?.profile ?? {};
    const planned = (trainingSessions ?? []).filter((s: TrainingSession) => s.status === 'ACCEPTED' || s.status === 'COMPLETED');
    const brief = (s: TrainingSession) => ({ date: s.session_date, title: s.title, sport_type: s.sport_type, duration_minutes: s.duration_minutes, target_tss: s.target_tss, focus: s.focus, status: s.status });
    const text = await postCoach({
      mode: 'morning_note',
      message: 'What should the athlete keep in mind about today\'s training?',
      context: {
        today,
        todays_sessions: planned.filter((s: TrainingSession) => s.session_date === today).map((s: TrainingSession) => ({ ...brief(s), details: s.details })),
        this_mornings_check: changes.map((r) => ({ status: r.status, reason: r.reason, from: r.original.title, to: r.proposed.title })),
        readiness: today_readiness,
        training_load: { ctl: statusData?.pmc?.ctl, atl: statusData?.pmc?.atl, form_tsb: statusData?.pmc?.tsb },
        athlete: { ftp: p.ftp, lthr: p.lthr, notes: p.notes, injury_notes: p.injury_notes?.length ? p.injury_notes : undefined },
        recent_activities: activities.slice(0, 6).map((a) => ({
          date: getLocalDateString(new Date(a.start_date)), title: a.title, sport_type: a.sport_type, duration_minutes: Math.round(a.duration_seconds / 60),
          tss: Math.round(resolveTss(a, { ftp: p.ftp, lthr: p.lthr }).tss), perceived_exertion: a.perceived_exertion, knee_discomfort_level: a.knee_discomfort_level,
        })),
        recent_session_notes: planned.filter((s: TrainingSession) => s.completion_notes && s.session_date < today && s.session_date >= addDaysToDateOnly(today, -7))
          .map((s: TrainingSession) => ({ date: s.session_date, title: s.title, notes: s.completion_notes })),
        coming_sessions: planned.filter((s: TrainingSession) => s.session_date > today && s.session_date <= addDaysToDateOnly(today, 3)).map(brief),
        goals: (progress?.goal_progress ?? []).map((g: any) => ({ goal: g.goal, target_date: g.target_date, status_against_plan: g.status_against_plan })),
        coach_memory: memoryForAI(await dataService.getCoachMemory()),
      },
    });
    return parseConsiderations(text);
  }

  /** Turns a session's text into structured steps (exercises, sets, reps, load). Null when the reply is unusable. */
  public async structureSession(session: TrainingSession): Promise<StructuredWorkout | null> {
    const profile: any = (await dataService.getProfile?.()) ?? {};
    const notesText = [profile?.notes, ...(profile?.injury_notes ?? [])].filter(Boolean).join(' | ');
    // Gym work for an athlete signed in to COROS for gym workouts: write it with COROS's own exercises (cut to their equipment)
    let corosExercises: string[] | undefined;
    if (readGymAuth() && (session.sport_type === 'workout' || /gym|strength|weights?|lift|squat|deadlift|bench|press/i.test(`${session.title} ${session.focus} ${session.details}`))) {
      try { corosExercises = await exercisesForAthlete(String(profile?.notes ?? '')); } catch { /* the coach writes it in its own words */ }
    }
    const text = await postCoach({
      mode: 'structure_workout',
      message: 'Convert this planned session into structured steps.',
      context: {
        planned_session: { title: session.title, sport_type: session.sport_type, duration_minutes: session.duration_minutes, focus: session.focus, details: session.details },
        athlete_notes: notesText.slice(0, 600) || undefined,
        coros_exercises: corosExercises,
      },
    });
    const workout = parseWorkout(text);
    if (workout) storeWorkout(session, workout);
    return workout;
  }

  /** Matches a gym workout's exercises to COROS's own exercise list. Null when the reply is unusable. */
  public async matchGymExercises(workout: StructuredWorkout, list: string[]): Promise<GymPlan | null> {
    const items = workout.blocks.flatMap((b) => b.items.map((i) => ({ ...i, block: b.title, rounds: b.rounds })));
    const text = await postCoach({
      mode: 'coros_gym_map',
      message: 'Match each workout item to an exercise in exercise_list.',
      context: { workout_name: workout.name, items, exercise_list: list },
    });
    return parseGymPlan(text, list);
  }

  /** Asks the coach to fill the COROS tool's arguments from the workout; the result is checked against the tool's schema. */
  public async corosWorkoutArgs(workout: StructuredWorkout, tool: CorosTool, date: string, libraryExample?: string): Promise<{ args: Record<string, unknown>; problem?: string; raw: string } | { error: string; raw: string }> {
    const text = await postCoach({
      mode: 'coros_workout_args',
      message: `Fill in the arguments for ${tool.name}. The workout is for ${date}.`,
      context: { tool: { name: tool.name, description: tool.description, inputSchema: tool.inputSchema }, date, workout, library_example: libraryExample || undefined },
    });
    return { ...validateCorosArgs(text, tool), raw: text };
  }

  /**
   * Score a completed session against its plan with no AI call beyond the cached plan-text parse: duration, load and
   * the measurable checks run on each linked activity's recorded data. Returns the score for the caller to store.
   */
  public async scoreSession(session: TrainingSession): Promise<SessionScore> {
    const linkedIds = session.completed_activity_ids ?? [];
    if (linkedIds.length === 0) throw new Error('Link at least one activity to this session first.');
    const [profile, activities] = await Promise.all([dataService.getProfile(), dataService.getActivities()]);
    const linked = linkedIds
      .map((id) => activities.find((a) => a.id === id))
      .filter((a): a is Activity => Boolean(a));
    if (linked.length === 0) throw new Error('The activities linked to this session could not be found.');

    const loadProfile = { ftp: profile.ftp, lthr: profile.lthr, weight_kg: profile.weight_kg };
    const streams = await Promise.all(linked.map(async (a) => {
      if (a.streams_data?.length) return a.streams_data;
      try { return (await dataService.getActivityById(a.id))?.streams_data; } catch { return undefined; }
    }));

    let checks: PlanCheck[] = [];
    try {
      checks = await planChecksFor(session, profile.ftp);
    } catch (err) {
      console.warn('Could not build the plan checks for scoring:', err);
    }
    const thresholds = { ftp: profile.ftp || undefined, lthr: profile.lthr || undefined };
    const perActivity = streams.map((points) => evaluatePlanChecks(points, checks, thresholds));

    return scoreSession({
      planned_minutes: session.duration_minutes,
      planned_tss: session.target_tss,
      actual_minutes: linked.reduce((n, a) => n + a.duration_seconds / 60, 0),
      actual_tss: linked.reduce((n, a) => n + resolveTss(a, loadProfile).tss, 0),
      check_results: checks.map((_, i) => perActivity.map((r) => r[i])),
      activity_ids: linked.map((a) => a.id),
    });
  }

  /**
   * Estimate an activity's intensity (and so its TSS) from the athlete's notes plus the recorded
   * data, for activities without power. The model returns only an intensity factor; TSS is
   * computed here so the arithmetic is always consistent. `fast` uses the cheap model (bulk runs).
   */
  public async estimateActivityLoad(
    activity: Activity,
    profile: AthleteProfile,
    options: { fast?: boolean } = {}
  ): Promise<{ intensityFactor: number; tss: number; confidence: 'low' | 'medium' | 'high'; rationale: string }> {
    const seconds = activity.moving_time_seconds || activity.duration_seconds;
    const hours = seconds / 3600;
    if (!(hours > 0)) throw new Error('This activity has no recorded duration to estimate from.');

    const miles = kmToMi(activity.distance_meters / 1000);
    const feet = mToFt(activity.total_elevation_gain_m || 0);
    const zones = activity.time_in_hr_zones;
    const zoneValues = zones ? [zones.z1, zones.z2, zones.z3, zones.z4, zones.z5].map((v) => v || 0) : [];
    const zoneTotal = zoneValues.reduce((sum, v) => sum + v, 0);
    const hasHr = Boolean(activity.avg_hr) || zoneTotal > 0;
    const hasPower = (activity.avg_power || 0) > 0 || (activity.normalized_power || 0) > 0;

    const context = {
      profile: {
        lthr: profile.lthr || null,
        max_hr: profile.max_hr || null,
        ftp: profile.ftp || null,
        weight_lb: profile.weight_kg ? roundTo(kgToLb(profile.weight_kg), 1) : null,
      },
      activity: {
        title: activity.title,
        sport_type: activity.sport_type,
        tags: activity.tags,
        ebike_motor_assist: isEbike(activity) || undefined,
        date: getLocalDateString(new Date(activity.start_date)),
        moving_hours: roundTo(hours, 2),
        distance_mi: roundTo(miles, 1),
        elevation_gain_ft: Math.round(feet),
        avg_speed_mph: roundTo(miles / hours, 1),
        avg_grade_pct: activity.distance_meters > 0 ? roundTo(((activity.total_elevation_gain_m || 0) / activity.distance_meters) * 100, 1) : null,
        climb_rate_ft_per_hour: Math.round(feet / hours),
        avg_hr: activity.avg_hr,
        max_hr: activity.max_hr,
        hr_zone_percent: zoneTotal > 0
          ? Object.fromEntries(zoneValues.map((v, i) => [`z${i + 1}`, Math.round((v / zoneTotal) * 100)]))
          : undefined,
        avg_power: activity.avg_power,
        normalized_power: activity.normalized_power,
        pack_weight_lb: activity.pack_weight_kg ? roundTo(kgToLb(activity.pack_weight_kg), 1) : undefined,
        rpe: activity.perceived_exertion,
        gear_notes: activity.gear_notes,
      },
      data_available: { heart_rate: hasHr, power: hasPower, gps_and_time_only: !hasHr && !hasPower },
      athlete_profile_notes: profile.notes?.trim() || null,
      athlete_notes: activity.effort_notes?.trim() || null,
    };

    const request = (fast: boolean) =>
      postCoach({
        mode: 'load_estimate',
        message: 'Estimate the intensity factor for this activity.',
        context,
        fast,
      });
    let text: string;
    try {
      text = await request(Boolean(options.fast));
    } catch (err) {
      // A server-side failure (often a timeout on the larger model): retry once on the small, fast model
      if (!options.fast && err instanceof CoachApiError && err.status >= 500) text = await request(true);
      else throw err;
    }

    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    let parsed: { intensity_factor?: unknown; confidence?: unknown; rationale?: unknown };
    try {
      parsed = JSON.parse(start >= 0 && end > start ? text.slice(start, end + 1) : text);
    } catch {
      throw new Error('The coach returned an estimate that could not be read.');
    }
    const rawIf = Number(parsed.intensity_factor);
    if (!Number.isFinite(rawIf) || rawIf <= 0) throw new Error('The coach did not return a usable intensity.');

    const intensityFactor = roundTo(Math.min(1.2, Math.max(0.2, rawIf)), 2);
    const confidence = parsed.confidence === 'high' || parsed.confidence === 'medium' ? parsed.confidence : 'low';
    return {
      intensityFactor,
      tss: tssFromIntensity(hours, intensityFactor),
      confidence,
      rationale: typeof parsed.rationale === 'string' ? parsed.rationale.trim().slice(0, 500) : '',
    };
  }
}

export const coachEngine = new GeminiCoachEngine();
