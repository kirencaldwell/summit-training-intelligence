import { estimateMunter, isMunterSport, type MunterParams } from '../munter';
import type { Activity, AICoachMessage, AICoachToolCall, AthleteProfile, Goal, MetricStreamPoint, ProposedGoalAction, ProposedPlanAction, SessionScore, TrainingSession } from '../../types';
import { dataService } from '../supabase';
import { calculatePMC, calculatePowerCurve, calculatePowerReadiness, resolveTss, tssFromIntensity } from '../trainingMath';
import { CoachApiError, coachRequestExtras, readCoachError } from '../coachSettings';
import { isEbike } from '../tags';
import { summarizeStreams } from '../streamSummary';
import { intensityCharacter, sameDayTotals } from '../intensityCharacter';
import { evaluatePlanChecks, parsePlanChecks, type PlanCheck } from '../planChecks';
import { buildWeekSummaries, goalProgress } from '../trainingLog';
import { scoreSession } from '../sessionScore';
import { memoryForAI } from '../coachMemory';
import { parseWeekDraft, type CheckIn, type DraftSession, type WeekBudget } from '../weekBudget';
import { parseConsiderations, validateEdit, type MorningRecord, type ProposedEdit, type ReadinessAssessment } from '../morningCheck';
import type { ReadinessFacts } from '../readiness';
import { parseWorkout, storeWorkout, type StructuredWorkout } from '../workoutStructure';
import { parseSessionEdit, type SessionEditProposal } from '../sessionEditing';
import { exercisesForAthlete, parseGymPlan, readGymAuth, type GymPlan } from '../corosGym';
import { validateCorosArgs } from '../corosWorkout';
import type { CorosTool } from '../coros';
import { buildProgressContext } from './progressContext';
import { metricMenu, parseMetricProposals, withBaselines, type MetricContext, type TrackingMetric } from '../trackingMetrics';
import { parseReadinessReply, type GoalReadinessAssessment } from '../goalReadiness';
import { ftToM, kgToLb, kmToMi, mToFt, miToKm, roundTo } from '../units';
import {
  addDaysToDateOnly,
  getCurrentTrainingWeekStartDate,
  getLocalDateString,
  getNextTrainingWeekStartDate,
  getWeekStartDate,
  isIsoDate,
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

/** Everything the coach is told about one activity: summary numbers, intensity character and the condensed time-series. */
function activityBlock(
  a: Activity,
  streams: MetricStreamPoint[] | undefined,
  profile: AthleteProfile,
  all: Activity[],
  loadProfile: { ftp?: number; lthr?: number; weight_kg?: number },
  planCheckResults?: unknown[],
) {
  return {
    // The athlete's local date: a UTC date puts an evening ride on the next day and mismatches the plan
    date: getLocalDateString(new Date(a.start_date)),
    title: a.title,
    sport_type: a.sport_type,
    duration_minutes: Math.round(a.duration_seconds / 60),
    ...activityUnitsForAI(a),
    tss: Math.round(resolveTss(a, loadProfile).tss),
    moving_time_minutes: Math.round((a.moving_time_seconds || a.duration_seconds) / 60),
    stopped_minutes: a.moving_time_seconds > 0 && a.moving_time_seconds < a.duration_seconds * 0.97 ? Math.round((a.duration_seconds - a.moving_time_seconds) / 60) : undefined,
    avg_power: a.avg_power,
    max_power: a.max_power,
    normalized_power: a.normalized_power,
    intensity_factor: a.intensity_factor,
    avg_hr: a.avg_hr,
    max_hr: a.max_hr,
    avg_cadence: a.avg_cadence,
    // Total gain over the WHOLE activity time (descents and stops included): lower than the pace while climbing
    avg_vam_ft_per_hour: mToFtRounded(a.avg_vam_mh),
    travel_rates_while_moving: isMunterSport(a.sport_type) ? travelRatesForAI(estimateMunter(streams)) : undefined,
    time_in_hr_zones_seconds: a.time_in_hr_zones,
    time_in_power_zones_seconds: a.time_in_power_zones,
    plan_check_results: planCheckResults && planCheckResults.length ? planCheckResults : undefined,
    intensity_character: intensityCharacter(a, { ftp: profile.ftp || undefined, lthr: profile.lthr || undefined }),
    // Plans are usually written per day, so a session split over several rides (commute there and back) is compared as one
    same_day_same_sport: sameDayTotals(a, all, (x) => resolveTss(x, loadProfile).tss),
    pack_weight_lb: a.pack_weight_kg ? roundTo(kgToLb(a.pack_weight_kg), 1) : undefined,
    perceived_exertion: a.perceived_exertion,
    knee_discomfort_level: a.knee_discomfort_level,
    // The athlete's own description of the activity (how it went, what they did, what went wrong)
    athlete_notes: a.effort_notes?.trim() || undefined,
    gear_notes: a.gear_notes,
    tags: a.tags,
    ebike_motor_assist: isEbike(a) || undefined,
    time_series: summarizeStreams(streams, {
      ftp: profile.ftp || undefined,
      lthr: profile.lthr || undefined,
      maxHr: profile.max_hr || undefined,
      ebike: isEbike(a),
    }),
  };
}

/**
 * What the weekly plan needs from the athlete's history, without the bulk the other modes use: the profile fields that
 * shape a plan, the last few activities, last weeks' plan against actual, and for each goal only its status and the
 * metrics that are behind. A fuller context made the weekly plan slow, for no better plan.
 */
function compactPlanContext(statusData: any, recentActivities: any[], trainingLog: any[], goalProgress: any[]) {
  const p = statusData?.profile ?? {};
  return {
    athleteStatus: {
      ftp: p.ftp, lthr: p.lthr, max_hr: p.max_hr, weight_lb: p.weight_lb,
      notes: p.notes, injury_notes: p.injury_notes?.length ? p.injury_notes : undefined, recovery_routines: p.recovery_routines,
    },
    recent_activities: recentActivities.slice(0, 6).map((a) => ({
      date: a.date, title: a.title, sport_type: a.sport_type, duration_minutes: a.duration_minutes, moving_time_minutes: a.moving_time_minutes,
      tss: a.tss, avg_hr: a.avg_hr, elevation_gain_ft: a.elevation_gain_ft,
    })),
    planVsActualLastWeeks: (trainingLog ?? []).map((w) => ({
      week: w.week, planned_tss: w.planned_tss, actual_tss: w.actual_tss, missed: w.missed,
      planned_sessions: (w.planned_sessions ?? []).map((s: any) => `${s.date} ${s.title}${s.done ? '' : ' (not done)'}`),
    })),
    goalProgress: (goalProgress ?? []).map((g) => {
      const metrics: any[] = g.tracked_metrics ?? [];
      const behind = metrics.filter((m) => m.status === 'behind' || m.status === 'well_behind');
      return {
        goal: g.goal, target_date: g.target_date, weeks_to_go: g.weeks_to_go, status_against_plan: g.status_against_plan,
        next_target: g.next_target, ctl_gain_per_week_needed: g.ctl_gain_per_week_needed,
        metrics_behind: behind.map((m) => ({ metric: m.metric, now: m.now, target: m.target })),
        metrics_not_behind: metrics.length - behind.length,
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// Local data tools — gather context to send to the server-side Gemini proxy
// ---------------------------------------------------------------------------

function extractProposals(rawText: string, focusGoalId?: string): {
  cleanText: string;
  proposedPlan?: ProposedPlanAction;
  proposedGoal?: ProposedGoalAction;
} {
  if (!rawText) return { cleanText: '' };

  let cleanText = rawText;
  let proposedPlan: ProposedPlanAction | undefined;
  let proposedGoal: ProposedGoalAction | undefined;

  // Extract Goal proposal
  const goalRegex = /```(?:json:goal_proposal|json)\s*(\{[\s\S]*?"goal"[\s\S]*?\})\s*```/i;
  const goalMatch = rawText.match(goalRegex);
  if (goalMatch) {
    try {
      const parsed = JSON.parse(goalMatch[1]) as { summary?: string; goal: Goal; updates_goal_id?: string };
      if (parsed.goal && parsed.goal.name) {
        parsed.goal.id = parsed.goal.id || `goal-coach-${Date.now()}`;
        parsed.goal.status = parsed.goal.status || 'ACTIVE';
        parsed.goal.priority = parsed.goal.priority || 'A_RACE';
        parsed.goal.creator = 'coach';
        // The model proposes imperial targets; store metric like every other goal
        const imperial = parsed.goal as Goal & { target_distance_mi?: number; target_elevation_ft?: number };
        if (Number(imperial.target_distance_mi) > 0) {
          imperial.target_distance_km = roundTo(miToKm(Number(imperial.target_distance_mi)), 2);
        }
        if (Number(imperial.target_elevation_ft) > 0) {
          imperial.target_elevation_m = roundTo(ftToM(Number(imperial.target_elevation_ft)), 2);
        }
        delete imperial.target_distance_mi;
        delete imperial.target_elevation_ft;
        proposedGoal = {
          goal: parsed.goal,
          summary: parsed.summary || parsed.goal.objective_summary,
          // Only trust an update that targets the goal being discussed; anything else is a new goal
          updatesGoalId: focusGoalId && parsed.updates_goal_id === focusGoalId ? focusGoalId : undefined,
        };
        cleanText = cleanText.replace(goalMatch[0], '').trim();
      }
    } catch (err) {
      console.warn('Could not parse goal_proposal JSON block:', err);
    }
  }

  // Extract Plan proposal
  const planRegex = /```(?:json:plan_proposal|json)\s*(\{[\s\S]*?"sessions"[\s\S]*?\})\s*```/i;
  const planMatch = cleanText.match(planRegex);
  if (planMatch) {
    try {
      const parsed = JSON.parse(planMatch[1]) as ProposedPlanAction;
      if (Array.isArray(parsed.sessions) && parsed.sessions.length > 0) {
        // Dates decide where a session shows up on the dashboard, so never trust the model's week label:
        // derive each session's week (Monday start) from its own date.
        parsed.sessions = parsed.sessions.map((s, idx) => {
          const sessionDate = isIsoDate(s.session_date) ? s.session_date : isIsoDate(s.week_start_date) ? s.week_start_date : getNextMonday();
          return {
            id: s.id || `draft-${Date.now()}-${idx}`,
            week_start_date: getWeekStartDate(sessionDate),
            session_date: sessionDate,
            title: s.title || 'Training Session',
            sport_type: s.sport_type || 'cycling',
            duration_minutes: Number(s.duration_minutes) || 60,
            focus: s.focus || 'Endurance Training',
            details: s.details || '',
            target_tss: s.target_tss ? Number(s.target_tss) : undefined,
            status: 'PROPOSED',
          };
        });
        parsed.weekStartDate = parsed.sessions.map((s) => s.week_start_date).sort()[0];
        proposedPlan = parsed;
        cleanText = cleanText.replace(planMatch[0], '').trim();
      }
    } catch (err) {
      console.warn('Could not parse plan_proposal JSON block:', err);
    }
  }

  return { cleanText, proposedPlan, proposedGoal };
}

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

/** Returns the next Monday as a YYYY-MM-DD string (the dashboard's "upcoming week") */
function getNextMonday(): string {
  return getNextTrainingWeekStartDate();
}

/** The model has no clock: tell it today's date and the week boundaries so plans land on real dates. */
function calendarNote(now = new Date()): string {
  const weekday = now.toLocaleDateString('en-US', { weekday: 'long' });
  const thisWeek = getCurrentTrainingWeekStartDate(now);
  const nextWeek = getNextTrainingWeekStartDate(now);
  return `Today is ${weekday}, ${getLocalDateString(now)}. Training weeks run Monday to Sunday: this week starts ${thisWeek} (ends ${addDaysToDateOnly(thisWeek, 6)}), next week starts ${nextWeek} (ends ${addDaysToDateOnly(nextWeek, 6)}). Every session_date must be a real date in the week you are planning, and week_start_date must be that week's Monday.`;
}

// ---------------------------------------------------------------------------
// Gemini-powered Coach Engine (proxied through /api/coach serverless function)
// ---------------------------------------------------------------------------

class GeminiCoachEngine {
  /** Chat with the AI coach — key lives on the server, never in the bundle */
  public async processUserQuery(
    userQuery: string,
    previousMessages: AICoachMessage[] = [],
    focusGoalId?: string
  ): Promise<AICoachMessage> {
    const toolCalls: AICoachToolCall[] = [];

    // Gather all local context in a single unified step
    const { statusData, milestoneData, trainingSessions, allActivities, goals, focusGoal, progress, hasPowerTarget } =
      await gatherAthleteContext(focusGoalId);

    // POST to /api/coach — provider keys never ship in the bundle (Gemini's lives on the server;
    // Claude uses the athlete's own key from Coach Settings, sent per request)
    const { text, contextInfo } = await postCoachRaw({
      message: userQuery,
      calendar: calendarNote(),
      today: getLocalDateString(new Date()),
      // The goal being discussed/replanned, with its readiness, so the coach stays on it
      focusGoal: focusGoal ? { ...focusGoal, milestone_readiness: { ...milestoneData, goal: undefined } } : undefined,
      // Prior turns so the model keeps the conversation context (greeting/system/error msgs excluded)
      history: previousMessages
        .filter((m) => (m.sender === 'user' || m.sender === 'coach') && m.id !== 'init-msg' && !m.id.startsWith('err-'))
        // The coach memory and progress summary carry the long view; only the last few turns go as a transcript
        .slice(-8)
        .map((m) => ({ role: m.sender === 'user' ? 'user' : 'model', text: m.text })),
      // Server-side cheap model filters this down before the main model sees it
      fullData: {
        athleteStatus: statusData,
        activities: allActivities,
        goals,
        // The 20-minute power readiness only means something when the goal has a power target; leave it out otherwise
        milestoneReadiness: hasPowerTarget ? milestoneData : undefined,
        sessions: trainingSessions,
        progress,
        // Notes and recent findings: continuity that replaces most of the raw chat history
        memory: memoryForAI(await dataService.getCoachMemory()),
      },
    });

    // Show what the coach was really given (the filtered context the server reports), not the full local dataset
    if (contextInfo) toolCalls.push({ toolName: 'contextSentToCoach', args: {}, result: contextInfo });

    const { cleanText, proposedPlan, proposedGoal } = extractProposals(text || '', focusGoal?.id);

    return {
      id: `coach-msg-${Date.now()}`,
      sender: 'coach',
      text: cleanText || 'No response received. Please try again.',
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      toolCalls,
      proposedPlan,
      proposedGoal,
    };
  }

  /**
   * Assess how a newly added activity fits the athlete's accepted training plan and goals.
   * Returns markdown; the caller persists it with the activity.
   */
  /**
   * On-request, holistic judgement of how ready the athlete is for one goal. The model gets a curated
   * summary (goal, load trend, 12 weeks of training, recent best power, biggest efforts, plan adherence,
   * data quality) and answers with a status, a short summary and a few goal-specific dimensions.
   */
  public async assessGoalReadiness(goalId: string): Promise<GoalReadinessAssessment> {
    const [profile, activities, goals, sessions] = await Promise.all([
      dataService.getProfile(),
      dataService.getActivities(),
      dataService.getGoals(),
      dataService.getTrainingSessions(),
    ]);
    const goal = goals.find((g) => g.id === goalId);
    if (!goal) throw new Error('That goal could not be found.');

    const dayMs = 24 * 3600 * 1000;
    const now = new Date();
    const today = getLocalDateString(now);
    const dateDaysAgo = (n: number) => getLocalDateString(new Date(now.getTime() - n * dayMs));
    const loadProfile = { ftp: profile.ftp, lthr: profile.lthr, weight_kg: profile.weight_kg };
    const dayOf = (a: Activity) => a.start_date.slice(0, 10);
    const hoursOf = (a: Activity) => (a.moving_time_seconds || a.duration_seconds) / 3600;
    const milesOf = (a: Activity) => kmToMi(a.distance_meters / 1000);
    const feetOf = (a: Activity) => mToFt(a.total_elevation_gain_m || 0);

    // Motor-assisted rides don't measure the athlete's own output: keep them out of volume and power
    const own = activities.filter((a) => !isEbike(a));

    // Load trend
    const pmc = calculatePMC(activities, 120, loadProfile);
    const pmcOn = (daysAgo: number) => pmc.find((p) => p.date === dateDaysAgo(daysAgo)) ?? pmc[0];
    const pmcNow = pmc[pmc.length - 1];
    const loadPoint = (p?: { ctl: number; atl: number; tsb: number }) => p ? { ctl: roundTo(p.ctl, 1), atl: roundTo(p.atl, 1), tsb: roundTo(p.tsb, 1) } : null;

    // Weekly volume, newest first (12 weeks including the current one)
    const thisWeek = getCurrentTrainingWeekStartDate(now);
    const weeks = Array.from({ length: 12 }, (_, i) => addDaysToDateOnly(thisWeek, -7 * i));
    const weekly = weeks.map((weekStart) => {
      const inWeek = activities.filter((a) => getWeekStartDate(dayOf(a)) === weekStart);
      const ownInWeek = inWeek.filter((a) => !isEbike(a));
      return {
        week_start: weekStart,
        activities: ownInWeek.length,
        hours: roundTo(ownInWeek.reduce((s, a) => s + hoursOf(a), 0), 1),
        miles: roundTo(ownInWeek.reduce((s, a) => s + milesOf(a), 0), 1),
        vert_ft: Math.round(ownInWeek.reduce((s, a) => s + feetOf(a), 0)),
        tss: Math.round(inWeek.reduce((s, a) => s + resolveTss(a, loadProfile).tss, 0)),
        ebike_rides: inWeek.length - ownInWeek.length || undefined,
      };
    });

    const cutoff12w = now.getTime() - 84 * dayMs;
    const cutoff90d = now.getTime() - 90 * dayMs;
    const recent12w = activities.filter((a) => new Date(a.start_date).getTime() >= cutoff12w);
    const own90d = own.filter((a) => new Date(a.start_date).getTime() >= cutoff90d);

    const bySport: Record<string, { activities: number; hours: number; miles: number; vert_ft: number }> = {};
    for (const a of own.filter((x) => new Date(x.start_date).getTime() >= cutoff12w)) {
      const s = (bySport[a.sport_type] ??= { activities: 0, hours: 0, miles: 0, vert_ft: 0 });
      s.activities += 1;
      s.hours = roundTo(s.hours + hoursOf(a), 1);
      s.miles = roundTo(s.miles + milesOf(a), 1);
      s.vert_ft += Math.round(feetOf(a));
    }

    // Power: recent best versus all-time best, own efforts only
    const weightKg = profile.weight_kg || undefined;
    const recentCurve = calculatePowerCurve(own90d, weightKg);
    const allTimeCurve = calculatePowerCurve(own, weightKg);
    const powerFor = (sec: number) => {
      const r = recentCurve.find((p) => p.durationSeconds === sec);
      const all = allTimeCurve.find((p) => p.durationSeconds === sec);
      return {
        duration_minutes: sec / 60,
        best_watts_last_90_days: r?.watts || null,
        average_of_best_efforts_last_90_days: r?.meanWatts || null,
        efforts_counted: r?.sampleCount ?? 0,
        all_time_best_watts: all?.watts || null,
      };
    };

    const compact = (a: Activity) => ({
      date: dayOf(a),
      title: a.title,
      sport_type: a.sport_type,
      hours: roundTo(hoursOf(a), 1),
      miles: roundTo(milesOf(a), 1),
      vert_ft: Math.round(feetOf(a)),
      tss: Math.round(resolveTss(a, loadProfile).tss),
      pack_weight_lb: a.pack_weight_kg ? roundTo(kgToLb(a.pack_weight_kg), 1) : undefined,
      tags: a.tags?.length ? a.tags : undefined,
    });
    const topVert = [...own90d].sort((a, b) => feetOf(b) - feetOf(a)).slice(0, 5);
    const topDistance = [...own90d].sort((a, b) => milesOf(b) - milesOf(a)).slice(0, 5);
    const biggest = [...new Map([...topVert, ...topDistance].map((a) => [a.id, a])).values()].map(compact);

    // Plan: only sessions the athlete accepted
    const accepted = sessions.filter((s) => s.status === 'ACCEPTED' || s.status === 'COMPLETED');
    const past28 = accepted.filter((s) => s.session_date >= dateDaysAgo(28) && s.session_date < today);
    const upcoming = accepted
      .filter((s) => s.session_date >= today && s.session_date <= getLocalDateString(new Date(now.getTime() + 14 * dayMs)))
      .sort((a, b) => a.session_date.localeCompare(b.session_date))
      .map((s) => ({ date: s.session_date, title: s.title, sport_type: s.sport_type, duration_minutes: s.duration_minutes, target_tss: s.target_tss }));

    const sources = { power: 0, heart_rate: 0, ai_estimate: 0, baseline: 0 } as Record<string, number>;
    for (const a of recent12w) {
      const source = resolveTss(a, loadProfile).source;
      if (source === 'power') sources.power += 1;
      else if (source === 'ai') sources.ai_estimate += 1;
      else if (source === 'baseline') sources.baseline += 1;
      else sources.heart_rate += 1;
    }

    const daysRemaining = goal.target_date
      ? Math.ceil((new Date(`${goal.target_date}T12:00:00`).getTime() - now.getTime()) / dayMs)
      : null;

    const context = {
      today,
      goal: {
        ...goalForAI(goal),
        days_remaining: daysRemaining,
        weeks_remaining: daysRemaining !== null ? roundTo(daysRemaining / 7, 1) : null,
      },
      athlete: {
        ftp: profile.ftp || null,
        lthr: profile.lthr || null,
        weight_lb: profile.weight_kg ? roundTo(kgToLb(profile.weight_kg), 1) : null,
        notes: profile.notes?.trim() || null,
      },
      training_load: {
        now: loadPoint(pmcNow),
        four_weeks_ago: loadPoint(pmcOn(28)),
        eight_weeks_ago: loadPoint(pmcOn(56)),
        note: 'ctl = fitness, atl = fatigue, tsb = form (ctl - atl)',
      },
      weekly_training_last_12_weeks_newest_first: weekly,
      totals_by_sport_last_12_weeks: bySport,
      power_last_90_days: [powerFor(300), powerFor(1200), powerFor(3600)],
      biggest_efforts_last_90_days: biggest,
      plan: {
        accepted_sessions_last_28_days: past28.length,
        of_which_marked_completed: past28.filter((s) => s.status === 'COMPLETED').length,
        of_which_completed_with_linked_activities: past28.filter((s) => s.status === 'COMPLETED' && (s.completed_activity_ids?.length ?? 0) > 0).length,
        upcoming_14_days: upcoming,
      },
      data_quality: {
        activities_last_12_weeks: recent12w.length,
        training_load_basis: sources,
        ebike_rides_last_12_weeks: recent12w.filter((a) => isEbike(a)).length,
      },
    };

    const reply = await postCoach({
      mode: 'goal_readiness',
      message: 'Assess how ready the athlete is for this goal right now.',
      context,
    });
    return parseReadinessReply(String(reply ?? ''), goalId);
  }

  /**
   * Ask the coach which metrics are worth measuring weekly toward a goal, with a target for each. The coach only
   * chooses from a fixed set of measurable kinds; the proposals are validated here, and given a starting value
   * measured from the athlete's own activities.
   */
  public async proposeGoalMetrics(goalId: string, options: { startDate?: string } = {}): Promise<TrackingMetric[]> {
    const [profile, activities, goals, sessions, munter] = await Promise.all([
      dataService.getProfile(),
      dataService.getActivities(),
      dataService.getGoals(),
      dataService.getTrainingSessions(),
      dataService.getMunterParams().catch(() => ({})),
    ]);
    const goal = goals.find((g) => g.id === goalId);
    if (!goal) throw new Error('That goal could not be found.');
    const loadProfile = { ftp: profile.ftp, lthr: profile.lthr, weight_kg: profile.weight_kg };
    const ctx: MetricContext = { activities, sessions, pmc: calculatePMC(activities, 400, loadProfile), profile, loadProfile, munter };
    const today = getLocalDateString();
    const daysLeft = goal.target_date ? Math.ceil((new Date(`${goal.target_date}T12:00:00`).getTime() - Date.now()) / 86400000) : null;

    const reply = await postCoach({
      mode: 'goal_metrics',
      message: 'Choose the weekly metrics worth tracking toward this goal and set a target for each.',
      context: {
        today,
        goal: { ...goalForAI(goal), days_remaining: daysLeft, weeks_remaining: daysLeft !== null ? roundTo(daysLeft / 7, 1) : null },
        athlete: { ftp: profile.ftp || null, weight_lb: profile.weight_kg ? roundTo(kgToLb(profile.weight_kg), 1) : null, notes: profile.notes?.trim() || null },
        current_values: metricMenu(ctx),
      },
    });
    const parsed = parseMetricProposals(reply, goal, today);
    if (parsed.length === 0) throw new Error('The coach did not return any usable metrics. Try again.');
    return withBaselines(parsed, ctx, options.startDate);
  }

  public async assessActivity(activity: Activity): Promise<string> {
    // The list view omits the heavy time-series, so load it for the activity being assessed
    let withStreams = activity;
    if (!activity.streams_data?.length) {
      try {
        const full = await dataService.getActivityById(activity.id);
        if (full?.streams_data?.length) withStreams = { ...activity, streams_data: full.streams_data };
      } catch (err) {
        console.warn('Could not load activity streams for the assessment:', err);
      }
    }
    const [profile, activities, goals, sessions] = await Promise.all([
      dataService.getProfile(),
      dataService.getActivities(),
      dataService.getGoals(),
      dataService.getTrainingSessions(),
    ]);

    // Training-load days are keyed by UTC date (as calculatePMC builds them); dates shown to the coach are local
    const activityDate = activity.start_date.slice(0, 10);
    const dayMs = 24 * 3600 * 1000;
    const startMs = new Date(activity.start_date).getTime();

    // Make sure the activity itself is part of the load calculation even if the list is stale
    const withActivity = activities.some((a) => a.id === activity.id) ? activities : [activity, ...activities];
    const loadProfile = { ftp: profile.ftp, lthr: profile.lthr, weight_kg: profile.weight_kg };
    const pmc = calculatePMC(withActivity, 120, loadProfile);
    const dayBefore = new Date(startMs - dayMs).toISOString().slice(0, 10);
    const pmcAfter = pmc.find((p) => p.date === activityDate);
    const pmcBefore = pmc.find((p) => p.date === dayBefore);

    const tssWithin = (days: number) =>
      Math.round(
        withActivity
          .filter((a) => {
            const t = new Date(a.start_date).getTime();
            return t <= startMs && t > startMs - days * dayMs;
          })
          .reduce((sum, a) => sum + resolveTss(a, loadProfile).tss, 0)
      );

    const compact = (a: Activity) => ({
      date: getLocalDateString(new Date(a.start_date)),
      title: a.title,
      sport_type: a.sport_type,
      duration_minutes: Math.round(a.duration_seconds / 60),
      ...activityUnitsForAI(a),
      tss: Math.round(resolveTss(a, loadProfile).tss),
    });

    // Stage 2: what the planned session asked for, measured on this ride's recorded data
    const planCheckResults: { session: string; session_date: string; checks: ReturnType<typeof evaluatePlanChecks> }[] = [];
    try {
      const localDate = new Date(activity.start_date).toLocaleDateString('en-CA');
      const isPlanned = (s: TrainingSession) => s.status === 'ACCEPTED' || s.status === 'COMPLETED';
      // Sessions the athlete linked to this activity win; otherwise guess by day and sport, unless the session was linked to other activities
      const linked = sessions.filter((s) => isPlanned(s) && s.completed_activity_ids?.includes(activity.id));
      const planned = linked.length
        ? linked.slice(0, 3)
        : sessions
          .filter((s) => isPlanned(s) && s.session_date === localDate && s.sport_type === activity.sport_type && !(s.completed_activity_ids?.length))
          .slice(0, 2);
      for (const session of planned) {
        const checks = await planChecksFor(session, profile.ftp);
        if (!checks.length) continue;
        planCheckResults.push({
          session: session.title,
          session_date: session.session_date,
          checks: evaluatePlanChecks(withStreams.streams_data, checks, { ftp: profile.ftp || undefined, lthr: profile.lthr || undefined }),
        });
      }
    } catch (err) {
      // Optional extra: the assessment is still written without it
      console.warn('Could not run the plan checks:', err);
    }

    const context = {
      today: getLocalDateString(),
      profile: {
        ftp: profile.ftp || null,
        lthr: profile.lthr || null,
        max_hr: profile.max_hr || null,
        weight_lb: profile.weight_kg ? roundTo(kgToLb(profile.weight_kg), 1) : null,
        notes: profile.notes || undefined,
      },
      activity: activityBlock(activity, withStreams.streams_data, profile, withActivity, loadProfile, planCheckResults),
      training_load: {
        before_activity: pmcBefore ? { ctl: pmcBefore.ctl, atl: pmcBefore.atl, tsb: pmcBefore.tsb } : null,
        after_activity: pmcAfter ? { ctl: pmcAfter.ctl, atl: pmcAfter.atl, tsb: pmcAfter.tsb, day_tss: pmcAfter.tss } : null,
        tss_last_7_days_including_this: tssWithin(7),
        tss_last_28_days_including_this: tssWithin(28),
      },
      active_goals: goals
        .filter((g) => g.status === 'ACTIVE')
        .map((g) => ({
          name: g.name,
          sport_type: g.sport_type,
          target_date: g.target_date,
          objective_summary: g.objective_summary,
          target_distance_mi: kmToMiRounded(g.target_distance_km),
          target_elevation_ft: mToFtRounded(g.target_elevation_m),
          target_power_watts: g.target_power_watts,
          periodization_phases: g.periodization_phases,
        })),
      // Only plans the athlete accepted count; proposed/declined sessions are not the plan
      accepted_training_sessions: sessions
        .filter((s) => (s.status === 'ACCEPTED' || s.status === 'COMPLETED')
          && Math.abs(new Date(`${s.session_date}T12:00:00Z`).getTime() - startMs) <= 7 * dayMs)
        .map((s) => ({
          date: s.session_date,
          title: s.title,
          sport_type: s.sport_type,
          duration_minutes: s.duration_minutes,
          focus: s.focus,
          details: s.details,
          target_tss: s.target_tss,
          status: s.status,
          ...(s.completed_activity_ids?.includes(activity.id) ? { this_activity_was_linked_to_it_by_the_athlete: true } : {}),
        })),
      previous_activities_28_days: withActivity
        .filter((a) => a.id !== activity.id && new Date(a.start_date).getTime() < startMs && new Date(a.start_date).getTime() >= startMs - 28 * dayMs)
        .slice(0, 20)
        .map(compact),
      coach_memory: memoryForAI(await dataService.getCoachMemory()),
    };

    const text = await postCoach({
      mode: 'activity_assessment',
      message: 'Write the coach assessment for this new activity.',
      context,
    });
    if (!text) throw new Error('The coach returned an empty assessment.');
    return String(text).trim();
  }

  /**
   * Assess a completed planned session from the activities the athlete linked to it. Each activity is described
   * like a single-activity assessment, the plan's measurable checks are run on each one, and the coach sees the
   * combined totals against what was planned.
   */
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

  /** The coach rewrites one planned session as the athlete asks. `base` is a proposal being refined. Null when the reply is unusable. */
  public async editSession(session: TrainingSession, request: string, base?: Pick<TrainingSession, 'title' | 'duration_minutes' | 'target_tss' | 'focus' | 'details'>): Promise<SessionEditProposal | null> {
    const { statusData, trainingSessions } = await gatherAthleteContext();
    const p: any = statusData?.profile ?? {};
    const current = { ...session, ...(base ?? {}) };
    const text = await postCoach({
      mode: 'edit_session',
      message: `The athlete asks: ${request.trim().slice(0, 800)}`,
      context: {
        today: getLocalDateString(),
        session_date: session.session_date,
        planned_session: { title: current.title, sport_type: session.sport_type, duration_minutes: current.duration_minutes, target_tss: current.target_tss, focus: current.focus, details: current.details },
        training_load: { ctl: statusData?.pmc?.ctl, atl: statusData?.pmc?.atl, form_tsb: statusData?.pmc?.tsb },
        athlete: { ftp: p.ftp, lthr: p.lthr, weight_kg: p.weight_kg, notes: p.notes, injury_notes: p.injury_notes?.length ? p.injury_notes : undefined },
        other_sessions_this_week: (trainingSessions ?? [])
          .filter((s: TrainingSession) => s.id !== session.id && s.week_start_date === session.week_start_date && (s.status === 'ACCEPTED' || s.status === 'COMPLETED'))
          .map((s: TrainingSession) => ({ date: s.session_date, title: s.title, duration_minutes: s.duration_minutes, target_tss: s.target_tss, status: s.status })),
        coach_memory: memoryForAI(await dataService.getCoachMemory()),
      },
    });
    return parseSessionEdit(session, text);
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
   * Draft one week of sessions for the athlete's stated availability. The model only fills the available days; the
   * budget (how much training the week should hold) is worked out in software and the draft is checked against it.
   */
  public async generateWeekPlan(checkIn: CheckIn, budget: WeekBudget, extraNote?: string): Promise<DraftSession[]> {
    const { statusData, recentActivities, trainingLog, progress } = await gatherAthleteContext();
    const text = await postCoach({
      mode: 'weekly_plan',
      message: `Draft the sessions for the week starting ${checkIn.week_start}.${extraNote?.trim() ? ` The athlete also asks: ${extraNote.trim().slice(0, 500)}` : ''}`,
      context: {
        check_in: {
          week_start: checkIn.week_start,
          availability: budget.slots.map((slot) => ({ date: slot.date, weekday: slot.weekday, max_minutes: slot.max_minutes, sessions_allowed: slot.sessions_allowed, athlete_note: slot.note?.slice(0, 160) })),
          unavailable: checkIn.days.filter((d) => !d.available).map((d) => `${new Date(`${d.date}T12:00:00`).toLocaleDateString('en-US', { weekday: 'long' })} ${d.date}`),
          feeling: checkIn.feel,
          athlete_notes_for_the_week: checkIn.notes.trim().slice(0, 600) || undefined,
        },
        budget: {
          remaining_tss_min: budget.remaining_tss_min,
          remaining_tss_target: budget.remaining_tss_target,
          remaining_tss_max: budget.remaining_tss_max,
          max_session_tss: budget.max_session_tss,
          max_hard_days: budget.max_hard_days,
          slots: budget.slots,
          why: budget.reasons,
          fitness_now: { ctl: budget.ctl_now, atl: budget.atl_now, tsb: budget.tsb_now },
          recent_weekly_tss: { last_week: budget.recent.last_week_tss, usual_week: budget.recent.usual_week_tss },
        },
        ...compactPlanContext(statusData, recentActivities, trainingLog, progress.goal_progress),
        coach_memory: memoryForAI(await dataService.getCoachMemory()),
      },
    });
    const drafts = parseWeekDraft(text, checkIn.week_start);
    if (drafts.length === 0) throw new Error('The coach did not return a usable week. Try again.');
    return drafts;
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

  public async assessSession(session: TrainingSession): Promise<string> {
    const linkedIds = session.completed_activity_ids ?? [];
    if (linkedIds.length === 0) throw new Error('Link at least one activity to this session first.');
    const [profile, activities, goals, sessions] = await Promise.all([
      dataService.getProfile(),
      dataService.getActivities(),
      dataService.getGoals(),
      dataService.getTrainingSessions(),
    ]);
    const linked = linkedIds
      .map((id) => activities.find((a) => a.id === id))
      .filter((a): a is Activity => Boolean(a))
      .sort((a, b) => a.start_date.localeCompare(b.start_date));
    if (linked.length === 0) throw new Error('The activities linked to this session could not be found.');

    // The list view omits the heavy time-series, so load it for each linked activity
    const streams = new Map<string, MetricStreamPoint[] | undefined>();
    for (const a of linked) {
      let points = a.streams_data;
      if (!points?.length) {
        try {
          points = (await dataService.getActivityById(a.id))?.streams_data;
        } catch (err) {
          console.warn('Could not load activity streams for the session assessment:', err);
        }
      }
      streams.set(a.id, points);
    }

    const dayMs = 24 * 3600 * 1000;
    const loadProfile = { ftp: profile.ftp, lthr: profile.lthr, weight_kg: profile.weight_kg };
    const pmc = calculatePMC(activities, 120, loadProfile);
    const lastDate = linked[linked.length - 1].start_date.slice(0, 10);
    const pmcAfter = pmc.find((p) => p.date === lastDate);
    const sessionMs = new Date(`${session.session_date}T12:00:00Z`).getTime();

    // The plan's measurable checks, run on each linked activity
    let checks: PlanCheck[] = [];
    try {
      checks = await planChecksFor(session, profile.ftp);
    } catch (err) {
      console.warn('Could not build the plan checks:', err);
    }

    const totals = linked.reduce(
      (t, a) => ({
        minutes: t.minutes + Math.round(a.duration_seconds / 60),
        tss: t.tss + Math.round(resolveTss(a, loadProfile).tss),
      }),
      { minutes: 0, tss: 0 },
    );

    const context = {
      today: getLocalDateString(),
      profile: {
        ftp: profile.ftp || null,
        lthr: profile.lthr || null,
        max_hr: profile.max_hr || null,
        weight_lb: profile.weight_kg ? roundTo(kgToLb(profile.weight_kg), 1) : null,
        notes: profile.notes || undefined,
      },
      planned_session: {
        date: session.session_date,
        title: session.title,
        sport_type: session.sport_type,
        planned_duration_minutes: session.duration_minutes,
        focus: session.focus,
        details: session.details,
        planned_tss: session.target_tss,
      },
      athlete_notes_on_this_session: session.completion_notes?.trim() || undefined,
      linked_activities: linked.map((a) => ({
        ...activityBlock(
          a,
          streams.get(a.id),
          profile,
          activities,
          loadProfile,
          checks.length
            ? [{
                session: session.title,
                session_date: session.session_date,
                checks: evaluatePlanChecks(streams.get(a.id), checks, { ftp: profile.ftp || undefined, lthr: profile.lthr || undefined }),
              }]
            : undefined,
        ),
      })),
      combined_actual: { activities: linked.length, duration_minutes: totals.minutes, moving_time_minutes: Math.round(linked.reduce((n, a) => n + (a.moving_time_seconds || a.duration_seconds) / 60, 0)), tss: totals.tss },
      training_load_after: pmcAfter ? { ctl: pmcAfter.ctl, atl: pmcAfter.atl, tsb: pmcAfter.tsb, day_tss: pmcAfter.tss } : null,
      active_goals: goals
        .filter((g) => g.status === 'ACTIVE')
        .map((g) => ({
          name: g.name,
          sport_type: g.sport_type,
          target_date: g.target_date,
          objective_summary: g.objective_summary,
          target_distance_mi: kmToMiRounded(g.target_distance_km),
          target_elevation_ft: mToFtRounded(g.target_elevation_m),
          target_power_watts: g.target_power_watts,
          periodization_phases: g.periodization_phases,
        })),
      other_sessions_that_week: sessions
        .filter((s) => s.id !== session.id && (s.status === 'ACCEPTED' || s.status === 'COMPLETED')
          && Math.abs(new Date(`${s.session_date}T12:00:00Z`).getTime() - sessionMs) <= 4 * dayMs)
        .map((s) => ({ date: s.session_date, title: s.title, sport_type: s.sport_type, duration_minutes: s.duration_minutes, target_tss: s.target_tss, status: s.status })),
      coach_memory: memoryForAI(await dataService.getCoachMemory()),
    };

    const text = await postCoach({
      mode: 'session_assessment',
      message: 'Write the coach assessment of this completed planned session.',
      context,
    });
    if (!text) throw new Error('The coach returned an empty assessment.');
    return String(text).trim();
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
