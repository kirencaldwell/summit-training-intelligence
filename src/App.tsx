import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import type { User } from '@supabase/supabase-js';
import type { AICoachMessage, Activity, AthleteProfile, Goal, PMCDayPoint, PowerCurvePoint, ProposedPlanAction, TrainingSession, TrainingSessionStatus } from './types';
import { dataService, isSupabaseConfigured, supabase } from './lib/supabase';
import type { GoalReadinessAssessment } from './lib/goalReadiness';
import { installIntensityModel } from './lib/intensityModel';
import { calculatePMC, calculatePowerCurve, calculateVAM, canImproveWithAi, hasPowerCurveData, tssFromIntensity } from './lib/trainingMath';
import { addDaysToDateOnly, getCurrentTrainingWeekStartDate, getLocalDateString } from './lib/trainingSessions';
import { addFindings, addNote, EMPTY_MEMORY, parseStructuredAssessment, type CoachMemory } from './lib/coachMemory';
import { CoachMemoryContext } from './components/CoachMemoryContext';
import { Navbar } from './components/Navbar';
import { DashboardOverview } from './components/DashboardOverview';
import { ActivityList } from './components/ActivityList';
import { PowerCurveChart } from './components/PowerCurveChart';
import { PerformancePage, type PerformanceView } from './components/PerformancePage';
import { buildRoute, parseRoute } from './lib/route';
import { TravelPaceView } from './components/TravelPaceView';
import { TrainingWeekSection, type AppTab } from './components/TrainingWeekSection';
import { LongTermPlan } from './components/LongTermPlan';
import { backfillStartDate, type TrackingMetric } from './lib/trackingMetrics';
import { TrainingLog } from './components/TrainingLog';
import { ElevationCheckPanel, type ElevationChange } from './components/ElevationCheck';
import { HeartRateDistributionPage } from './components/HeartRateDistributionPage';
import { AICoachPanel, INITIAL_COACH_MESSAGES } from './components/AICoachPanel';
import { WeeklyCheckIn } from './components/WeeklyCheckIn';
import { CoachBrief } from './components/CoachBrief';
import { ProfilePage } from './components/ProfilePage';
import { CoachMemoryPanel } from './components/CoachMemoryPanel';
import type { DraftSession } from './lib/weekBudget';
import { ActivityDetailModal } from './components/ActivityDetailModal';
import { AthleteProfileModal } from './components/AthleteProfileModal';
import { DataSyncModal } from './components/ImportDataModal';
import { GoalsManager } from './components/GoalsManager';
import { GoogleSignInScreen } from './components/GoogleSignInScreen';
import { coachEngine } from './lib/ai/coachEngine';
import { syncCoachSettings } from './lib/coachSettings';
import { isCorosConnected, syncCorosConnection } from './lib/coros';
import { refreshReadiness, snapshotFor, type ReadinessSnapshot } from './lib/readiness';
import { runMorning } from './lib/morningRun';
import { DailyMessageView } from './components/DailyMessageView';
import { shareRecord, syncMorningState } from './lib/sharedState';
import {
  morningAutoApply, morningCheckedToday, readRecords, type MorningRecord, type SessionEdit,
} from './lib/morningCheck';
import { formatLbFromKg } from './lib/units';
import { collectTags, isEbike, EBIKE_TAG, normalizeTags } from './lib/tags';
import { detectEbike } from './lib/ebikeDetect';
import { ebikeCandidates, writeEbikeCheck } from './lib/ebikeChecks';
import { adoptMovingTime } from './lib/movingTime';
import { movingCandidates, writeMovingCheck } from './lib/movingChecks';
import {
  IntervalsError,
  clearIntervalsSettings,
  getIntervalsAccountStatus,
  syncIntervalsSettings,
  autoSyncDue,
  autoSyncStart,
  describeSync,
  getIntervalsSettings,
  isIntervalsSyncRunning,
  saveIntervalsSettings,
  syncFromIntervals,
} from './lib/intervals';
import { mergeMessages, planChatSync, sameMessages, toSyncable, type ChatSyncStatus } from './lib/coachChatSync';

import { Mountain, Zap } from 'lucide-react';

const CURRENT_YEAR = new Date().getFullYear();

// The direct COROS and Strava importers were removed (Intervals.icu replaces them); drop what they left in the browser
function removeLegacyImporterKeys() {
  try {
    for (const key of ['summit_coros_client_id', 'summit_coros_access_token', 'summit_coros_refresh_token', 'summit_coros_athlete', 'summit_strava_client_id']) {
      localStorage.removeItem(key);
    }
  } catch {
    // storage may be blocked
  }
}

export function App() {
  // Coach chat lives here so it survives tab switches (the panel unmounts), and is mirrored to localStorage for reloads
  // What the coach remembers: notes and recent findings, shared with assessments through a context
  const [coachMemory, setCoachMemory] = useState<CoachMemory>(EMPTY_MEMORY);
  const coachMemoryRef = useRef(coachMemory);
  const updateCoachMemory = (change: (memory: CoachMemory) => CoachMemory) => {
    const next = change(coachMemoryRef.current);
    coachMemoryRef.current = next;
    setCoachMemory(next);
    void dataService.saveCoachMemory(next);
  };
  const [coachMessages, setCoachMessages] = useState<AICoachMessage[]>(() => {
    try {
      const saved = localStorage.getItem('summit-coach-messages');
      const parsed = saved ? JSON.parse(saved) : null;
      // Swap any previously saved greeting for the current one
      if (Array.isArray(parsed) && parsed.length) {
        return parsed.map((m: AICoachMessage) => (m.id === 'init-msg' ? INITIAL_COACH_MESSAGES[0] : m));
      }
    } catch { /* ignore corrupt/unavailable storage */ }
    return INITIAL_COACH_MESSAGES;
  });
  useEffect(() => {
    try { localStorage.setItem('summit-coach-messages', JSON.stringify(coachMessages)); } catch { /* ignore */ }
  }, [coachMessages]);

  useEffect(() => { removeLegacyImporterKeys(); }, []);

  // Each view has its own address (the URL hash), read here so a refresh or a shared link opens the same view
  const [initialRoute] = useState(() => parseRoute(typeof window !== 'undefined' ? window.location.hash : ''));
  const [activeTab, setActiveTab] = useState<AppTab>(initialRoute.tab);
  const [performanceView, setPerformanceView] = useState<PerformanceView>(initialRoute.performance);
  const [powerCurveYear, setPowerCurveYear] = useState<'all' | number>('all');
  const [dataMode] = useState<'local' | 'supabase'>(dataService.getMode());
  
  const [profile, setProfile] = useState<AthleteProfile | null>(null);
  const loadProfile = profile ? { ftp: profile.ftp, lthr: profile.lthr, weight_kg: profile.weight_kg } : undefined;
  const [activities, setActivities] = useState<Activity[]>([]);
  // Learn from the athlete's own power rides and AI estimates how hard activities without power were. This also
  // makes it the model the load calculations consult, so it must run before anything below uses them.
  const intensityModel = useMemo(
    () => installIntensityModel(activities, { ftp: profile?.ftp, lthr: profile?.lthr, weight_kg: profile?.weight_kg }),
    [activities, profile?.ftp, profile?.lthr, profile?.weight_kg],
  );
  const [goals, setGoals] = useState<Goal[]>([]);
  const [trainingSessions, setTrainingSessions] = useState<TrainingSession[]>([]);
  const sessionsRef = useRef<TrainingSession[]>([]);
  sessionsRef.current = trainingSessions;
  const [authUser, setAuthUser] = useState<User | null>(null);
  const [chatSync, setChatSync] = useState<ChatSyncStatus>({ state: 'idle' });
  const [authReady, setAuthReady] = useState(!isSupabaseConfigured);
  const [appError, setAppError] = useState('');
  // A short message after an automatic Intervals.icu import (or a problem with it)
  const [syncNotice, setSyncNotice] = useState<{ text: string; tone: 'ok' | 'problem' } | null>(null);

  // Goal the coach chat is focused on (set from the Goals tab), with an optional prompt to prefill
  const [coachFocus, setCoachFocus] = useState<{ goalId: string; prompt?: string } | null>(null);
  // AI training-load estimates: per-activity progress/errors, plus the bulk run over many activities
  const [estimatingIds, setEstimatingIds] = useState<string[]>([]);
  const [estimateErrors, setEstimateErrors] = useState<Record<string, string>>({});
  const [bulkEstimate, setBulkEstimate] = useState<{ running: boolean; done: number; total: number; failed: number; message?: string }>(
    { running: false, done: 0, total: 0, failed: 0 }
  );
  const bulkCancelRef = useRef(false);
  const [assessingIds, setAssessingIds] = useState<string[]>([]);
  const [assessmentErrors, setAssessmentErrors] = useState<Record<string, string>>({});
  const [selectedActivity, setSelectedActivity] = useState<Activity | null>(null);
  const [isProfileModalOpen, setIsProfileModalOpen] = useState<boolean>(false);
  // After first sign-in, open the profile once so the athlete can enter their thresholds
  const hasPromptedProfileRef = useRef(false);
  const [profileNeedsSetup, setProfileNeedsSetup] = useState(false);
  // Coming back from COROS's approval page opens the Import data window on its COROS tab
  const [cameFromCoros] = useState<boolean>(() => typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('coros') === 'connected');
  const [isStravaModalOpen, setIsStravaModalOpen] = useState<boolean>(cameFromCoros);
  // Today's sleep and recovery from COROS, when it is connected
  const [corosSnapshot, setCorosSnapshot] = useState<ReadinessSnapshot | undefined>(() => snapshotFor());

  // Load active data
  const loadAppData = async () => {
    const p = await dataService.getProfile();
    const a = await dataService.getActivities();
    const g = await dataService.getGoals();
    const sessions = await dataService.getTrainingSessions();
    setProfile(p);
    // A profile with no thresholds means the athlete hasn't supplied their data yet: prompt once per visit
    if (!hasPromptedProfileRef.current && !p.ftp && !p.lthr && !p.max_hr && !p.weight_kg) {
      hasPromptedProfileRef.current = true;
      setProfileNeedsSetup(true);
      setIsProfileModalOpen(true);
    }
    setActivities(a);
    setGoals(g);
    setTrainingSessions(sessions);
  };

  const handleAddGoal = async (newGoal: Goal) => {
    const savedGoal = await dataService.addGoal(newGoal);
    setGoals((prev) => [savedGoal, ...prev.filter(g => g.id !== savedGoal.id)]);
  };

  // useCallback-free is fine here: the panel only runs this when a new prompt arrives
  const handleFocusPromptConsumed = () => setCoachFocus((prev) => (prev ? { ...prev, prompt: undefined } : prev));

  const handleUpdateGoal = async (goalId: string, updates: Partial<Goal>) => {
    const saved = await dataService.updateGoal(goalId, updates);
    if (!saved) throw new Error('Goal not found. It may have been deleted.');
    setGoals((prev) => prev.map((g) => (g.id === goalId ? { ...g, ...saved } : g)));
  };

  const handleAcceptProposedGoal = async (goal: Goal, updatesGoalId?: string) => {
    if (updatesGoalId) {
      // Replan of an existing goal: apply the coach's fields, keep its status, creator and debrief
      const changes: Partial<Goal> = {};
      const keys = [
        'name', 'sport_type', 'priority', 'objective_summary', 'timeframe_text', 'target_date',
        'target_distance_km', 'target_elevation_m', 'target_power_watts', 'notes',
        'periodization_phases', 'milestones',
      ] as const;
      for (const key of keys) {
        if (goal[key] !== undefined) (changes as Record<string, unknown>)[key] = goal[key];
      }
      await handleUpdateGoal(updatesGoalId, changes);
      return;
    }
    const savedGoal = await dataService.addGoal(goal);
    setGoals((prev) => [savedGoal, ...prev.filter(g => g.id !== savedGoal.id)]);
  };

  // Run the readiness assessment and store it with the goal so other devices see it. If the database can't
  // keep it (the column hasn't been added yet) the panel falls back to this browser.
  const handleAssessGoalReadiness = async (goalId: string): Promise<{ assessment: GoalReadinessAssessment; synced: boolean }> => {
    const assessment = await coachEngine.assessGoalReadiness(goalId);
    try {
      const saved = await dataService.updateGoal(goalId, { readiness_assessment: assessment });
      if (saved) {
        setGoals((prev) => prev.map((g) => (g.id === goalId ? { ...g, readiness_assessment: saved.readiness_assessment ?? assessment } : g)));
        return { assessment, synced: true };
      }
    } catch (err) {
      console.warn('Readiness assessment could not be saved with the goal:', err);
    }
    return { assessment, synced: false };
  };

  // Metrics the coach chooses for a goal (validated, with starting values), and saving the ones the athlete keeps
  const handleSuggestMetrics = (goalId: string) => coachEngine.proposeGoalMetrics(goalId);
  const handleSaveMetrics = async (goalId: string, metrics: TrackingMetric[]) => {
    const result = await dataService.saveGoalMetrics(goalId, metrics);
    setGoals((prev) => prev.map((g) => (g.id === goalId ? { ...g, tracking_metrics: metrics } : g)));
    return result;
  };

  // Set up metrics for every active goal that has none, measured from when its plan began (what is already done counts)
  const handleBackfillMetrics = async () => {
    const results: { goal: string; count?: number; synced?: boolean; error?: string }[] = [];
    for (const goal of goals.filter((g) => g.status === 'ACTIVE' && !(g.tracking_metrics?.length))) {
      try {
        const metrics = await coachEngine.proposeGoalMetrics(goal.id, { startDate: backfillStartDate(goal) });
        const { synced } = await handleSaveMetrics(goal.id, metrics);
        results.push({ goal: goal.name, count: metrics.length, synced });
      } catch (err) {
        results.push({ goal: goal.name, error: err instanceof Error ? err.message : 'Could not set up metrics.' });
      }
    }
    return results;
  };

  const handleCompleteGoal = async (goalId: string, debriefNotes: string) => {
    await dataService.completeGoal(goalId, debriefNotes);
    await loadAppData();
  };

  const handleDeleteGoal = async (goalId: string) => {
    await dataService.deleteGoal(goalId);
    setGoals((prev) => prev.filter(g => g.id !== goalId));
  };

  // Edit an activity's name, sport and tags; merge only the changed fields so loaded streams are kept
  const handleUpdateActivity = async (
    id: string,
    updates: Pick<Partial<Activity>, 'title' | 'sport_type' | 'tags' | 'effort_notes' | 'pack_weight_kg' | 'perceived_exertion'>
  ) => {
    const before = activities.find((a) => a.id === id);
    const notesChanged = 'effort_notes' in updates && (updates.effort_notes ?? '') !== (before?.effort_notes ?? '');
    const effortInputsChanged = notesChanged
      || ('pack_weight_kg' in updates && (updates.pack_weight_kg ?? null) !== (before?.pack_weight_kg ?? null))
      || ('perceived_exertion' in updates && (updates.perceived_exertion ?? null) !== (before?.perceived_exertion ?? null));
    const notesCleared = notesChanged && !updates.effort_notes?.trim();
    const ebikeChanged = Boolean(before) && 'tags' in updates && isEbike({ tags: updates.tags }) !== isEbike(before!);
    // Un-tagging a ride the detector tagged is a no for good: it is never auto-tagged again
    if (before && 'tags' in updates && isEbike(before) && !isEbike({ tags: updates.tags })) {
      writeEbikeCheck(id, { state: 'rejected', at: new Date().toISOString() });
    }

    // Removing the description drops the AI estimate so the activity falls back to heart rate / baseline
    const toSave = notesCleared && before?.tss_source === 'ai'
      ? { ...updates, estimated_tss: null, estimated_if: null, tss_source: null, tss_confidence: null, tss_rationale: null, tss_estimated_at: null }
      : updates;
    const saved = await dataService.updateActivity(id, toSave as Partial<Activity>);
    const patch: Partial<Activity> = {
      title: saved.title,
      sport_type: saved.sport_type,
      tags: saved.tags ?? [],
      effort_notes: saved.effort_notes,
      pack_weight_kg: saved.pack_weight_kg,
      perceived_exertion: saved.perceived_exertion,
      estimated_tss: saved.estimated_tss,
      estimated_if: saved.estimated_if,
      tss_source: saved.tss_source,
      tss_confidence: saved.tss_confidence,
      tss_rationale: saved.tss_rationale,
      tss_estimated_at: saved.tss_estimated_at,
    };
    setActivities((prev) => prev.map((a) => (a.id === id ? { ...a, ...patch } : a)));
    setSelectedActivity((prev) => (prev?.id === id ? { ...prev, ...patch } : prev));

    // Changed description (or pack / RPE alongside one): have the AI re-process it, then the curves update.
    // Switching e-bike on or off also invalidates an existing AI estimate or one based on notes.
    if (before && ((effortInputsChanged && saved.effort_notes?.trim()) || (ebikeChanged && !notesCleared && (before.tss_source === 'ai' || saved.effort_notes?.trim())))) {
      void handleEstimateActivity({ ...before, ...patch } as Activity);
    }
  };

  // Estimate an activity's training load from its notes and recorded data, and save it with the activity
  const handleEstimateActivity = async (activity: Activity, options: { fast?: boolean } = {}): Promise<{ ok: boolean; error?: string }> => {
    if (!profile) return { ok: false, error: 'Profile is not loaded yet.' };
    setEstimatingIds((prev) => [...prev, activity.id]);
    setEstimateErrors((prev) => ({ ...prev, [activity.id]: '' }));
    try {
      const estimate = await coachEngine.estimateActivityLoad(activity, profile, options);
      const saved = await dataService.updateActivity(activity.id, {
        estimated_tss: estimate.tss,
        estimated_if: estimate.intensityFactor,
        tss_source: 'ai',
        tss_confidence: estimate.confidence,
        tss_rationale: estimate.rationale,
        tss_estimated_at: new Date().toISOString(),
      });
      const patch: Partial<Activity> = {
        estimated_tss: saved.estimated_tss,
        estimated_if: saved.estimated_if,
        tss_source: saved.tss_source,
        tss_confidence: saved.tss_confidence,
        tss_rationale: saved.tss_rationale,
        tss_estimated_at: saved.tss_estimated_at,
      };
      setActivities((prev) => prev.map((a) => (a.id === activity.id ? { ...a, ...patch } : a)));
      setSelectedActivity((prev) => (prev?.id === activity.id ? { ...prev, ...patch } : prev));
      return { ok: true };
    } catch (err: any) {
      console.error('Load estimate failed:', err);
      const error = err?.message || 'Could not estimate training load.';
      setEstimateErrors((prev) => ({ ...prev, [activity.id]: error }));
      return { ok: false, error };
    } finally {
      setEstimatingIds((prev) => prev.filter((id) => id !== activity.id));
    }
  };

  const handleCancelBulkEstimate = () => { bulkCancelRef.current = true; };

  // Estimate every activity the AI can improve (no power, and no heart rate or with notes), a few at a time.
  // Each result is saved as it arrives, so a cancelled or failed run keeps its progress and can simply be run again.
  const handleBulkEstimate = async () => {
    if (!profile || bulkEstimate.running) return;
    const queue = activities.filter((a) => canImproveWithAi(a, loadProfile));
    if (queue.length === 0) return;

    bulkCancelRef.current = false;
    setBulkEstimate({ running: true, done: 0, total: queue.length, failed: 0 });
    let done = 0;
    let failed = 0;
    let fatal: string | undefined;
    let next = 0;

    const worker = async () => {
      while (!bulkCancelRef.current && !fatal) {
        const activity = queue[next++];
        if (!activity) return;
        let result: { ok: boolean; error?: string } = { ok: false };
        for (let attempt = 0; attempt < 3 && !bulkCancelRef.current && !fatal; attempt++) {
          result = await handleEstimateActivity(activity, { fast: true });
          if (result.ok) break;
          // A missing/rejected key or unconfigured server fails every call: stop instead of burning through the list
          if (/api key|coach settings|not configured|rejected/i.test(result.error ?? '')) {
            fatal = result.error;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 3000 * (attempt + 1)));
        }
        if (result.ok) done++;
        else failed++;
        setBulkEstimate({ running: true, done, total: queue.length, failed });
      }
    };

    await Promise.all([worker(), worker(), worker()]);
    setBulkEstimate({
      running: false,
      done,
      total: queue.length,
      failed,
      message: fatal ?? (bulkCancelRef.current ? 'Stopped. Progress is saved; run it again to continue.' : undefined),
    });
  };

  // The list query leaves out the heavy streams_data (map + time-series), so fetch it when an activity is opened
  const handleOpenActivity = (activity: Activity | null) => {
    setSelectedActivity(activity);
    if (!activity || (activity.streams_data && activity.streams_data.length > 0)) return;
    void dataService.getActivityById(activity.id)
      .then((full) => {
        if (!full?.streams_data?.length) return;
        setSelectedActivity((prev) => (prev?.id === full.id ? { ...prev, streams_data: full.streams_data } : prev));
      })
      .catch((err) => console.warn('Could not load activity streams:', err));
  };

  // Ask the coach how an activity fits the accepted plan and goals, and save it with the activity
  const handleAssessActivity = async (activity: Activity) => {
    setAssessingIds((prev) => [...prev, activity.id]);
    setAssessmentErrors((prev) => ({ ...prev, [activity.id]: '' }));
    try {
      const text = await coachEngine.assessActivity(activity);
      const structured = parseStructuredAssessment(text);
      if (structured) {
        updateCoachMemory((m) => addFindings(m, structured, { source: 'activity', ref: activity.id, about: activity.title, date: getLocalDateString(new Date(activity.start_date)) }));
      }
      const saved = await dataService.updateActivity(activity.id, {
        coach_assessment: text,
        coach_assessment_at: new Date().toISOString(),
      });
      const patch = { coach_assessment: saved.coach_assessment, coach_assessment_at: saved.coach_assessment_at };
      setActivities((prev) => prev.map((a) => (a.id === activity.id ? { ...a, ...patch } : a)));
      setSelectedActivity((prev) => (prev?.id === activity.id ? { ...prev, ...patch } : prev));
    } catch (err: any) {
      console.error('Activity assessment failed:', err);
      setAssessmentErrors((prev) => ({ ...prev, [activity.id]: err?.message || 'Could not generate the assessment.' }));
    } finally {
      setAssessingIds((prev) => prev.filter((id) => id !== activity.id));
    }
  };

  // Moving time: devices that never paused their timer saved the whole elapsed time, breaks included. Work the real
  // moving time out of the recording and rescale what depended on it (the VAM, and an AI estimate's load from its intensity).
  const [isFixingMovingTimes, setIsFixingMovingTimes] = useState(false);
  const fixMovingTimes = async (list: Activity[]): Promise<{ scanned: number; fixed: Activity[] }> => {
    const fixed: Activity[] = [];
    let scanned = 0;
    for (const activity of list) {
      let points = activity.streams_data;
      if (!points?.length) {
        try { points = (await dataService.getActivityById(activity.id))?.streams_data; } catch { continue; }
      }
      scanned += 1;
      const adopted = adoptMovingTime(activity.moving_time_seconds || activity.duration_seconds, activity.duration_seconds, points);
      if (!adopted) {
        writeMovingCheck(activity.id, { state: 'clear', at: new Date().toISOString() });
        continue;
      }
      const seconds = adopted.moving_seconds;
      const updates: Partial<Activity> = { moving_time_seconds: seconds };
      if (activity.total_elevation_gain_m > 0) updates.avg_vam_mh = calculateVAM(activity.total_elevation_gain_m, seconds) || undefined;
      if (activity.tss_source === 'ai' && (activity.estimated_if ?? 0) > 0) updates.estimated_tss = tssFromIntensity(seconds / 3600, activity.estimated_if!);
      try {
        const saved = await dataService.updateActivity(activity.id, updates);
        const patch: Partial<Activity> = {
          moving_time_seconds: saved.moving_time_seconds, avg_vam_mh: saved.avg_vam_mh, estimated_tss: saved.estimated_tss,
        };
        setActivities((prev) => prev.map((a) => (a.id === activity.id ? { ...a, ...patch } : a)));
        setSelectedActivity((prev) => (prev?.id === activity.id ? { ...prev, ...patch } : prev));
        writeMovingCheck(activity.id, { state: 'fixed', at: new Date().toISOString(), from: activity.moving_time_seconds, to: seconds });
        fixed.push(activity);
      } catch (err) {
        console.warn('Could not save the moving time:', err);
      }
    }
    return { scanned, fixed };
  };
  const announceMovingTimes = (fixed: Activity[]) => {
    if (fixed.length === 0) return;
    setSyncNotice({
      text: `Corrected the moving time of ${fixed.length} ${fixed.length === 1 ? 'activity' : 'activities'} (${fixed.slice(0, 2).map((a) => a.title).join(', ')}${fixed.length > 2 ? '…' : ''}) to leave out the breaks. Training load and the coach now use it.`,
      tone: 'ok',
    });
  };
  const handleFixAllMovingTimes = async () => {
    setIsFixingMovingTimes(true);
    try {
      const result = await fixMovingTimes(movingCandidates(activities));
      announceMovingTimes(result.fixed);
      return result;
    } finally {
      setIsFixingMovingTimes(false);
    }
  };
  // Once the data is in, look at the newest activities nobody has checked yet
  const movingLoadScanRef = useRef(false);
  useEffect(() => {
    if (movingLoadScanRef.current || activities.length === 0) return;
    movingLoadScanRef.current = true;
    const candidates = movingCandidates(activities, undefined, 10);
    if (candidates.length === 0) return;
    void fixMovingTimes(candidates).then(({ fixed }) => announceMovingTimes(fixed)).catch((err) => console.warn('Moving-time check failed:', err));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activities.length > 0]);

  // E-bike detection: look at rides that were never judged and tag the ones that pass the detector
  const [isScanningEbikes, setIsScanningEbikes] = useState(false);
  const scanEbikes = async (list: Activity[]): Promise<{ scanned: number; tagged: Activity[] }> => {
    const tagged: Activity[] = [];
    let scanned = 0;
    if (!profile) return { scanned, tagged };
    const thresholds = { weight_kg: profile.weight_kg, ftp: profile.ftp, lthr: profile.lthr, max_hr: profile.max_hr };
    for (const activity of list) {
      let points = activity.streams_data;
      if (!points?.length) {
        try { points = (await dataService.getActivityById(activity.id))?.streams_data; } catch { continue; }
      }
      const result = detectEbike(activity, points, thresholds);
      scanned += 1;
      if (result.ebike) {
        try {
          await handleUpdateActivity(activity.id, { tags: normalizeTags([...(activity.tags ?? []), EBIKE_TAG]) });
          writeEbikeCheck(activity.id, { state: 'tagged', at: new Date().toISOString(), reasons: result.reasons });
          tagged.push(activity);
        } catch (err) {
          console.warn('Could not tag the e-bike ride:', err);
        }
      } else {
        writeEbikeCheck(activity.id, { state: 'clear', at: new Date().toISOString(), insufficient: result.insufficient });
      }
    }
    return { scanned, tagged };
  };
  const announceEbikes = (tagged: Activity[]) => {
    if (tagged.length === 0) return;
    setSyncNotice({
      text: `Tagged ${tagged.length} ${tagged.length === 1 ? 'ride' : 'rides'} as e-bike: ${tagged.slice(0, 3).map((a) => a.title).join(', ')}${tagged.length > 3 ? '…' : ''}. Not right? Open the ride and switch off E-bike, and it will not be tagged again.`,
      tone: 'ok',
    });
  };
  const scanNewEbikes = (imported: Activity[]) => {
    const candidates = ebikeCandidates(imported);
    if (candidates.length === 0) return;
    void scanEbikes(candidates).then(({ tagged }) => announceEbikes(tagged)).catch((err) => console.warn('E-bike detection failed:', err));
  };
  const handleScanAllEbikes = async () => {
    setIsScanningEbikes(true);
    try {
      const result = await scanEbikes(ebikeCandidates(activities));
      announceEbikes(result.tagged);
      return result;
    } finally {
      setIsScanningEbikes(false);
    }
  };

  // Once the data is in, check the newest rides nobody has judged yet (anything imported on another device or earlier)
  const ebikeLoadScanRef = useRef(false);
  useEffect(() => {
    if (ebikeLoadScanRef.current || !profile || activities.length === 0) return;
    ebikeLoadScanRef.current = true;
    scanNewEbikes(ebikeCandidates(activities, undefined, 10));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile, activities.length > 0]);

  const handleFitImport = (importedActivities: Activity[]) => {
    if (importedActivities.length > 0) {
      setActivities((prev) => [...importedActivities, ...prev]);
      setSelectedActivity(importedActivities[0]);
      scanNewEbikes(importedActivities);
    }
  };

  // Existing activities that an import filled in (e.g. names and types from a Strava CSV)
  const handleActivitiesUpdated = (updated: Activity[]) => {
    const byId = new Map(updated.map((a) => [a.id, a]));
    setActivities((prev) => prev.map((a) => (byId.has(a.id) ? { ...a, ...byId.get(a.id)! , streams_data: a.streams_data } : a)));
    setSelectedActivity((prev) => (prev && byId.has(prev.id) ? { ...prev, ...byId.get(prev.id)!, streams_data: prev.streams_data } : prev));
  };

  // Adopt terrain-model elevation gains (the VAM follows from the gain)
  const handleApplyElevation = async (changes: ElevationChange[]) => {
    const applied = new Map<string, { gain: number; vam?: number }>();
    try {
      for (const change of changes) {
        const activity = activities.find((a) => a.id === change.id);
        if (!activity) continue;
        const gain = Math.round(change.gain_m);
        const seconds = activity.moving_time_seconds || activity.duration_seconds;
        const vam = seconds > 0 ? calculateVAM(gain, seconds) || undefined : undefined;
        await dataService.updateActivity(change.id, { total_elevation_gain_m: gain, avg_vam_mh: vam });
        applied.set(change.id, { gain, vam });
      }
    } finally {
      // Whatever was saved is shown, even if a later one failed
      const patch = (a: Activity) => (applied.has(a.id) ? { ...a, total_elevation_gain_m: applied.get(a.id)!.gain, avg_vam_mh: applied.get(a.id)!.vam } : a);
      setActivities((prev) => prev.map(patch));
      setSelectedActivity((prev) => (prev ? patch(prev) : prev));
    }
  };

  // Keep a route outline worked out for an older activity, so its card draws instantly next time
  const handleRoutePreview = useCallback((id: string, outline: string) => {
    setActivities((prev) => prev.map((a) => (a.id === id ? { ...a, map_summary_polyline: outline } : a)));
    dataService.updateActivity(id, { map_summary_polyline: outline }).catch((err) => console.warn('Could not save the route preview:', err));
  }, []);

  const handleDeleteActivity = async (activity: Activity) => {
    await dataService.deleteActivity(activity.id);
    setActivities((prev) => prev.filter((item) => item.id !== activity.id));
    setSelectedActivity((prev) => prev?.id === activity.id ? null : prev);
  };

  const handleUpdateTrainingSession = async (id: string, status: TrainingSessionStatus) => {
    const updated = await dataService.updateTrainingSessionStatus(id, status);
    setTrainingSessions((previous) => previous.map((session) => session.id === id ? updated : session));
  };

  // The weekly check-in: availability in, a checked week out
  const [isCheckInOpen, setIsCheckInOpen] = useState(false);

  // The Training tab is three views on a phone; a link to a goal or metric opens the one that holds it
  type TrainingView = 'week' | 'log' | 'plan';
  const [trainingView, setTrainingView] = useState<TrainingView>(initialRoute.training);

  // State to address: every change of view adds a history entry (the first one replaces the starting entry)
  const routeStarted = useRef(false);
  useEffect(() => {
    const next = buildRoute(activeTab, trainingView, performanceView);
    if (window.location.hash === next || (next === '#/' && !window.location.hash)) { routeStarted.current = true; return; }
    const url = `${window.location.pathname}${window.location.search}${next}`;
    if (routeStarted.current) window.history.pushState(null, '', url);
    else window.history.replaceState(null, '', url);
    routeStarted.current = true;
  }, [activeTab, trainingView, performanceView]);
  // Address to state: the back and forward buttons, or an edited address
  useEffect(() => {
    const onRoute = () => {
      const r = parseRoute(window.location.hash);
      setActiveTab(r.tab);
      setTrainingView(r.training);
      setPerformanceView(r.performance);
      window.scrollTo(0, 0);
    };
    window.addEventListener('popstate', onRoute);
    return () => window.removeEventListener('popstate', onRoute);
  }, []);
  const handleNavigate = (tab: AppTab, target?: string) => {
    if (tab === 'training' && target && /^(goal|metric)-/.test(target)) setTrainingView('plan');
    setActiveTab(tab);
  };

  const handleAcceptWeekPlan = async (weekStart: string, drafts: DraftSession[], replaceIds: string[]) => {
    for (const id of replaceIds) await dataService.deleteTrainingSession(id);
    const proposed = await dataService.replaceProposedTrainingSessions(weekStart, drafts);
    const accepted: TrainingSession[] = [];
    for (const session of proposed) accepted.push(await dataService.updateTrainingSessionStatus(session.id, 'ACCEPTED'));
    const gone = new Set(replaceIds);
    setTrainingSessions((previous) => [
      ...previous.filter((s) => !gone.has(s.id) && !(s.week_start_date === weekStart && s.status === 'PROPOSED')),
      ...accepted,
    ]);
  };

  // The morning check: how recovered the athlete is (COROS sleep, HRV, recovery), and if poorly, an easier version of
  // today's session, applied by itself or suggested (the athlete's choice), with the original kept so it can be restored
  const [morningRecords, setMorningRecords] = useState<Record<string, MorningRecord>>(() => readRecords());
  const saveMorningRecord = async (record: MorningRecord) => {
    setMorningRecords((prev) => ({ ...prev, [record.session_id]: record }));
    await shareRecord(record).catch((err) => console.warn('The morning change could not be shared with your other devices:', err));
  };
  const applySessionEdit = async (session: TrainingSession, edit: SessionEdit) => {
    const [saved] = await dataService.saveTrainingSessions([{ ...session, ...edit }]);
    setTrainingSessions((prev) => prev.map((s) => (s.id === session.id ? { ...s, ...edit, ...(saved ?? {}), id: s.id, status: s.status, completed_activity_ids: s.completed_activity_ids, coach_assessment: s.coach_assessment, coach_assessment_at: s.coach_assessment_at, auto_score: s.auto_score } : s)));
  };
  const handleMorningDecision = async (record: MorningRecord, action: 'apply' | 'keep' | 'undo') => {
    const session = trainingSessions.find((s) => s.id === record.session_id);
    if (action === 'keep') return saveMorningRecord({ ...record, status: 'kept' });
    if (!session) return;
    if (action === 'apply') await applySessionEdit(session, record.proposed);
    else await applySessionEdit(session, record.original);
    await saveMorningRecord({ ...record, status: action === 'apply' ? 'applied' : 'undone' });
  };
  const runMorningCheck = async (snapshot: ReadinessSnapshot) => {
    // Pick up anything the home service or another device has already done today
    await syncMorningState(snapshot.date);
    setMorningRecords(readRecords());
    if (morningCheckedToday(snapshot.date)) return;
    await runMorning({
      today: snapshot.date,
      by: 'app',
      snapshot,
      sessions: sessionsRef.current,
      autoApply: morningAutoApply(),
      propose: (session, assessment) => coachEngine.proposeMorningEdit(session, snapshot.facts, assessment),
      apply: applySessionEdit,
      save: saveMorningRecord,
    });
  };
  const morningRunRef = useRef(false);
  useEffect(() => {
    if (morningRunRef.current || !corosSnapshot || !profile || trainingSessions.length === 0) return;
    if (corosSnapshot.date !== getLocalDateString() || morningCheckedToday() || new Date().getHours() >= 14) return;
    morningRunRef.current = true;
    runMorningCheck(corosSnapshot).catch((err) => console.warn('The morning check could not finish:', err));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [corosSnapshot, profile, trainingSessions.length > 0]);

  // The home service can change today's session while the app is closed or in the background: when the app is looked at
  // again, fetch its records and, if there is something new, the sessions
  useEffect(() => {
    if (!profile?.id) return;
    const pull = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const before = JSON.stringify(readRecords());
        await syncMorningState(getLocalDateString());
        const records = readRecords();
        setMorningRecords(records);
        setCorosSnapshot((current) => snapshotFor() ?? current);
        if (JSON.stringify(records) !== before) setTrainingSessions(await dataService.getTrainingSessions());
      } catch (err) {
        console.warn('Could not fetch the morning check from your account:', err);
      }
    };
    void pull();
    document.addEventListener('visibilitychange', pull);
    return () => document.removeEventListener('visibilitychange', pull);
  }, [profile?.id]);

  // Sessions being scored right now (software only: duration, load and the plan's measurable checks)
  const [scoringSessionIds, setScoringSessionIds] = useState<string[]>([]);

  const scoreTrainingSession = async (session: TrainingSession): Promise<{ synced: boolean }> => {
    setScoringSessionIds((ids) => [...ids, session.id]);
    try {
      const score = await coachEngine.scoreSession(session);
      const { session: saved, synced } = await dataService.saveSessionScore(session.id, score);
      setTrainingSessions((previous) => previous.map((s) => (s.id === session.id ? { ...saved, auto_score: score } : s)));
      return { synced };
    } finally {
      setScoringSessionIds((ids) => ids.filter((x) => x !== session.id));
    }
  };

  const handleScoreTrainingSession = async (id: string) => {
    const session = trainingSessions.find((s) => s.id === id);
    if (!session) throw new Error('Training session not found.');
    return scoreTrainingSession(session);
  };

  const handleCompleteTrainingSession = async (id: string, activityIds: string[], notes = '') => {
    let { session, synced } = await dataService.completeTrainingSession(id, activityIds);
    // The athlete's notes on how it went (only saved when they changed)
    const before = sessionsRef.current.find((s) => s.id === id)?.completion_notes ?? '';
    if (notes.trim() !== before.trim()) {
      const saved = await dataService.saveSessionNotes(id, notes);
      session = { ...session, completion_notes: notes.trim() || undefined };
      synced = synced && saved.synced;
    } else if (before) {
      session = { ...session, completion_notes: before };
    }
    sessionsRef.current = sessionsRef.current.map((s) => (s.id === id ? session : s));
    setTrainingSessions((previous) => previous.map((s) => (s.id === id ? session : s)));
    // Score it straight away, in the background: the verdict appears on the card when it is ready
    if (activityIds.length > 0) {
      scoreTrainingSession(session).catch((err) => console.warn('Could not score the session:', err));
    }
    return { synced };
  };

  const handleAssessTrainingSession = async (id: string) => {
    // Read through the ref: a session completed a moment ago is not in this render's state yet
    const session = sessionsRef.current.find((s) => s.id === id);
    if (!session) throw new Error('Training session not found.');
    const text = await coachEngine.assessSession(session);
    const structured = parseStructuredAssessment(text);
    if (structured) {
      updateCoachMemory((m) => addFindings(m, structured, { source: 'session', ref: session.id, about: session.title, date: session.session_date }));
    }
    const { session: saved, synced } = await dataService.saveSessionAssessment(id, text);
    // Keep what this device holds that the saved row may not carry (links and notes kept locally until the SQL is run)
    const merged: TrainingSession = { ...saved, completion_notes: saved.completion_notes ?? session.completion_notes, completed_activity_ids: saved.completed_activity_ids ?? session.completed_activity_ids };
    sessionsRef.current = sessionsRef.current.map((s) => (s.id === id ? merged : s));
    setTrainingSessions((previous) => previous.map((s) => (s.id === id ? merged : s)));
    return { synced };
  };

  const handleReopenTrainingSession = async (id: string) => {
    const session = await dataService.reopenTrainingSession(id);
    setTrainingSessions((previous) => previous.map((s) => (s.id === id ? session : s)));
  };

  // Delete sessions from the dashboard. Each is removed from the screen only once the database has dropped it.
  const handleDeleteTrainingSessions = async (ids: string[]) => {
    const deleted: string[] = [];
    try {
      for (const id of ids) {
        await dataService.deleteTrainingSession(id);
        deleted.push(id);
      }
    } finally {
      const gone = new Set(deleted);
      setTrainingSessions((previous) => previous.filter((session) => !gone.has(session.id)));
    }
  };

  const handleAcceptProposedPlan = async (proposal: ProposedPlanAction) => {
    if (proposal.type === 'REPLACE_WEEK') {
      // Each week in the proposal is swapped wholesale (the database and the screen end up identical)
      const weeks = [...new Set(proposal.sessions.map((s) => s.week_start_date))];
      for (const week of weeks) {
        const weekEnd = addDaysToDateOnly(week, 6);
        const drafts = proposal.sessions
          .filter((s) => s.week_start_date === week)
          .map((s) => ({
            week_start_date: s.week_start_date,
            session_date: s.session_date,
            title: s.title,
            sport_type: s.sport_type,
            duration_minutes: s.duration_minutes,
            focus: s.focus,
            details: s.details,
            target_tss: s.target_tss,
          }));
        const accepted = await dataService.replaceWeekWithAcceptedSessions(week, drafts);
        setTrainingSessions((previous) => [
          ...previous.filter((session) =>
            session.status === 'COMPLETED'
            || (session.week_start_date !== week && (session.session_date < week || session.session_date > weekEnd))
          ),
          ...accepted,
        ]);
      }
    } else if (proposal.type === 'DELETE') {
      for (const session of proposal.sessions) {
        await dataService.deleteTrainingSession(session.id);
      }
      const deleteIds = new Set(proposal.sessions.map((s) => s.id));
      setTrainingSessions((previous) => previous.filter((s) => !deleteIds.has(s.id)));
    } else {
      // CREATE or UPDATE
      const toSave: TrainingSession[] = proposal.sessions.map((s) => ({
        ...s,
        status: 'ACCEPTED',
      }));
      const saved = await dataService.saveTrainingSessions(toSave);
      const savedIds = new Set(saved.map((s) => s.id));
      setTrainingSessions((previous) => [
        ...previous.filter((s) => !savedIds.has(s.id)),
        ...saved,
      ]);
    }
  };

  const handleSaveProfile = async (updated: Partial<AthleteProfile>) => {
    const newProfile = await dataService.updateProfile(updated);
    setProfile(newProfile);
  };

  const handleSignOut = async () => {
    if (!supabase) return;
    const { error } = await supabase.auth.signOut();
    if (error) setAppError(`Sign out failed: ${error.message}`);
    else {
      // The signed-in account holds the Intervals.icu key, so don't leave a copy behind in this browser
      if (getIntervalsAccountStatus().state === 'saved') clearIntervalsSettings();
      removeLegacyImporterKeys();
    }
  };

  useEffect(() => {
    if (!supabase) {
      setAuthReady(true);
      void loadAppData().catch((err) => setAppError(err.message));
      return;
    }

    let active = true;
    const applyUser = (user: User | null) => {
      dataService.setAuthenticatedUser(user);
      setAuthUser(user);
      setAuthReady(true);
      if (!user) {
        setProfile(null);
        setActivities([]);
        setGoals([]);
        setAppError('');
      }
    };

    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      if (active) applyUser(session?.user || null);
    });

    void supabase.auth.getSession()
      .then(({ data, error }) => {
        if (!active) return;
        if (error) setAppError(error.message);
        applyUser(data.session?.user || null);
      })
      .catch((err) => {
        if (!active) return;
        setAppError(err.message || 'Unable to restore your Google session.');
        setAuthReady(true);
      });

    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!supabase || !authUser) return;
    let active = true;
    dataService.setAuthenticatedUser(authUser);
    setAppError('');
    void loadAppData()
      .then(() => { if (active) setAppError(''); })
      .catch((err) => { if (active) setAppError(err.message || 'Unable to load your account data.'); });
    return () => { active = false; };
  }, [authUser]);

  useEffect(() => {
    if (isSupabaseConfigured && !authUser) return;
    let active = true;
    dataService.getCoachMemory().then((memory) => {
      if (!active) return;
      coachMemoryRef.current = memory;
      setCoachMemory(memory);
    }).catch((err) => console.warn('Could not load the coach memory:', err));
    return () => { active = false; };
  }, [authUser]);

  // Keep the coach chat in step with the account's stored copy: merge both, then write back what's new.
  const coachMessagesRef = useRef(coachMessages);
  coachMessagesRef.current = coachMessages;
  const chatSyncRunningRef = useRef(false);
  const chatSyncAgainRef = useRef(false);
  const syncCoachChat = async () => {
    if (!isSupabaseConfigured || !authUser) return;
    if (chatSyncRunningRef.current) {
      chatSyncAgainRef.current = true;
      return;
    }
    chatSyncRunningRef.current = true;
    try {
      const remote = await dataService.getCoachChat();
      const plan = planChatSync(remote, coachMessagesRef.current);
      // Messages from another device; merge into whatever is current so nothing typed meanwhile is lost,
      // and keep the same array when nothing changed so this doesn't trigger another sync
      if (plan.adoptRemote) {
        setCoachMessages((previous) => {
          const next = mergeMessages(previous, plan.merged);
          return sameMessages(next, previous) ? previous : next;
        });
      }
      if (plan.save) await dataService.saveCoachChat(toSyncable(plan.merged));
      setChatSync({ state: 'synced', at: Date.now() });
    } catch (err) {
      console.warn('Coach chat sync failed:', err);
      const detail = err instanceof Error ? err.message : 'Unknown error';
      // A missing table is a setup problem; anything else (offline, expired session, permissions) is shown as a sync error
      setChatSync(/coach_chats|schema cache|does not exist/i.test(detail) && !/permission|policy/i.test(detail)
        ? { state: 'unavailable', detail }
        : { state: 'error', detail });
    } finally {
      chatSyncRunningRef.current = false;
      if (chatSyncAgainRef.current) {
        chatSyncAgainRef.current = false;
        void syncCoachChat();
      }
    }
  };
  const syncCoachChatRef = useRef(syncCoachChat);
  syncCoachChatRef.current = syncCoachChat;

  // On sign-in, and shortly after the chat changes
  useEffect(() => {
    if (!isSupabaseConfigured || !authUser) return;
    const timer = setTimeout(() => void syncCoachChatRef.current(), 1200);
    return () => clearTimeout(timer);
  }, [authUser, coachMessages]);

  // Pick up messages written on another device when this one comes back into view, and while the Coach tab is open
  useEffect(() => {
    if (!isSupabaseConfigured || !authUser) return;
    const refresh = () => { if (document.visibilityState === 'visible') void syncCoachChatRef.current(); };
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    const interval = activeTab === 'coach' ? setInterval(refresh, 30000) : undefined;
    return () => {
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
      if (interval) clearInterval(interval);
    };
  }, [authUser, activeTab]);

  // Pull new activities from Intervals.icu when the app opens and whenever it comes back into view
  const dataReady = profile !== null;
  const intervalsAutoSync = async () => {
    const settings = getIntervalsSettings();
    if (!settings || !autoSyncDue(settings) || isIntervalsSyncRunning()) return;
    try {
      const result = await syncFromIntervals({ apiKey: settings.apiKey, oldest: autoSyncStart(settings) });
      saveIntervalsSettings({ ...settings, lastSyncAt: new Date().toISOString() });
      if (result.imported.length > 0) {
        setActivities((previous) => [...result.imported, ...previous]);
        scanNewEbikes(result.imported);
      }
      if (result.updated.length > 0) handleActivitiesUpdated(result.updated);
      if (result.imported.length > 0 || result.updated.length > 0) {
        setSyncNotice({ text: `Intervals.icu: ${describeSync(result)}`, tone: 'ok' });
      }
    } catch (err) {
      console.warn('Intervals.icu sync failed:', err);
      // A rejected key won't fix itself; anything else (offline, busy) is retried on the next visit
      if (err instanceof IntervalsError && err.status === 401) {
        setSyncNotice({ text: 'Intervals.icu rejected your API key. Reconnect it under Import Data.', tone: 'problem' });
      }
    }
  };
  const intervalsAutoSyncRef = useRef(intervalsAutoSync);
  intervalsAutoSyncRef.current = intervalsAutoSync;

  useEffect(() => {
    if (!dataReady) return;
    // Bring the key in line with the account first, so a device that was never set up still syncs
    void syncIntervalsSettings().finally(() => void intervalsAutoSyncRef.current());
    // The coach's AI choice and key follow the account too, so a new device is ready to use
    void syncCoachSettings();
    // The COROS connection follows the account too; then today's sleep and recovery are read (again in the morning,
    // when the night's figures are final)
    void syncCorosConnection().then(async () => {
      if (!isCorosConnected()) return;
      const today = snapshotFor();
      const stale = !today || (new Date().getHours() < 12 && Date.now() - new Date(today.fetched_at).getTime() > 90 * 60 * 1000);
      if (!stale) return;
      try { setCorosSnapshot(await refreshReadiness()); } catch (err) { console.warn('COROS could not be read:', err); }
    });
    if (cameFromCoros) window.history.replaceState(null, '', `${window.location.pathname}${window.location.hash}`);
    const refresh = () => { if (document.visibilityState === 'visible') void intervalsAutoSyncRef.current(); };
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [dataReady]);

  if (isSupabaseConfigured && !authReady) {
    return (
      <div className="min-h-screen bg-summit-dark flex items-center justify-center text-cyan-400 font-mono text-sm">
        Checking Google sign-in...
      </div>
    );
  }

  if (isSupabaseConfigured && !authUser) {
    return <GoogleSignInScreen error={appError} />;
  }

  if (appError && authUser) {
    return (
      <div className="min-h-screen bg-summit-dark flex flex-col items-center justify-center gap-4 px-4 text-center text-slate-100">
        <h1 className="text-xl font-bold">Could not load your private training data</h1>
        <p className="max-w-xl text-sm text-rose-300">{appError}</p>
        <div className="flex gap-3">
          <button onClick={() => window.location.reload()} className="rounded-lg bg-cyan-500 px-4 py-2 text-sm font-semibold text-slate-950">Retry</button>
          <button onClick={handleSignOut} className="rounded-lg border border-white/15 px-4 py-2 text-sm text-slate-200">Sign out</button>
        </div>
      </div>
    );
  }

  if (!profile) {
    return (
      <div className="min-h-screen bg-summit-dark flex items-center justify-center text-cyan-400 font-mono text-sm">
        Initializing Summit Multi-Sport Engine...
      </div>
    );
  }

  // Calculated engine series
  const pmcData: PMCDayPoint[] = calculatePMC(activities, 90, loadProfile);
  const powerCurveYears = Array.from(new Set([
    CURRENT_YEAR,
    ...activities
      .map((activity) => new Date(activity.start_date).getFullYear())
      .filter(Number.isFinite),
  ])).sort((a, b) => b - a);
  const powerCurveActivities = powerCurveYear === 'all'
    ? activities
    : activities.filter((activity) => new Date(activity.start_date).getFullYear() === powerCurveYear);
  const powerCurveData: PowerCurvePoint[] = calculatePowerCurve(powerCurveActivities, profile.weight_kg);
  const powerCurveActivityCount = powerCurveActivities.filter(hasPowerCurveData).length;
  // The dashboard lists every accepted session from this week onward, in date order, so it matches
  // whatever week the coach planned (not only the next one)
  const currentWeekStartDate = getCurrentTrainingWeekStartDate();
  const upcomingSessions = trainingSessions
    .filter((session) =>
      (session.status === 'ACCEPTED' || session.status === 'COMPLETED')
      && session.session_date >= currentWeekStartDate
    )
    .sort((a, b) => a.session_date.localeCompare(b.session_date));

  return (
    <CoachMemoryContext.Provider value={{ memory: coachMemory, remember: (text) => updateCoachMemory((m) => addNote(m, text, 'coach')) }}>
    <div className="min-h-screen bg-summit-dark text-slate-100 flex flex-col font-sans selection:bg-cyan-500 selection:text-slate-950">
      {/* Navigation Header */}
      <Navbar
        profile={profile}
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        dataMode={dataMode}
        onSyncStrava={() => setIsStravaModalOpen(true)}
        onOpenProfile={() => setIsProfileModalOpen(true)}
        isAuthenticated={Boolean(authUser)}
        authEmail={authUser?.email || ''}
        onSignOut={handleSignOut}
      />

      {/* Main Content Body */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6 md:py-8 pb-28 xl:pb-8 space-y-6">
        {syncNotice && (
          <div
            role="status"
            className={`flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-sm ${
              syncNotice.tone === 'ok'
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                : 'border-amber-500/30 bg-amber-500/10 text-amber-200'
            }`}
          >
            <span>{syncNotice.text}</span>
            <button type="button" onClick={() => setSyncNotice(null)} aria-label="Dismiss" className="shrink-0 font-semibold opacity-80 hover:opacity-100">Dismiss</button>
          </div>
        )}
        {activeTab === 'dashboard' && (
          <DashboardOverview
            profile={profile}
            goals={goals}
            activities={activities}
            pmcData={pmcData}
            trainingSessions={upcomingSessions}
            onAssessGoalReadiness={handleAssessGoalReadiness}
            onOpenActivity={handleOpenActivity}
            onNavigateTab={setActiveTab}
            onOpenProfile={() => setIsProfileModalOpen(true)}
            onOpenToday={isSupabaseConfigured ? () => setActiveTab('today') : undefined}
          />
        )}

        {activeTab === 'today' && (
          <DailyMessageView
            records={Object.values(morningRecords)}
            onDecision={(record, action) => void handleMorningDecision(record, action)}
            onOpenWeek={() => { setTrainingView('week'); setActiveTab('training'); }}
          />
        )}

        {activeTab === 'training' && (
          <div className="space-y-4 xl:space-y-8">
            <header className="border-b border-white/10 pb-3 xl:pb-4">
              <h1 className="text-2xl font-extrabold text-white tracking-tight">Training</h1>
              <p className="hidden sm:block text-xs text-slate-400">What's left this week, the log of what you've done, and the long-term plan toward your goals.</p>
            </header>
            {/* On a phone or tablet the three parts are separate views; the full desktop layout shows them all */}
            <div role="tablist" aria-label="Training sections" className="xl:hidden sticky top-0 z-30 -mx-1 flex gap-1 rounded-xl border border-white/10 bg-slate-950/90 p-1 backdrop-blur">
              {([['week', 'This week'], ['log', 'Log'], ['plan', 'Long-term']] as [TrainingView, string][]).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={trainingView === id}
                  onClick={() => setTrainingView(id)}
                  className={`min-h-10 flex-1 rounded-lg px-2 text-sm font-semibold transition-colors ${trainingView === id ? 'bg-cyan-500/20 text-cyan-200' : 'text-slate-400 hover:text-white'}`}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className={trainingView === 'week' ? '' : 'hidden xl:block'}>
            <TrainingWeekSection
              trainingSessions={upcomingSessions}
              allSessions={trainingSessions}
              activities={activities}
              onOpenActivity={handleOpenActivity}
              onNavigateTab={setActiveTab}
              onDeleteTrainingSessions={handleDeleteTrainingSessions}
              onCompleteTrainingSession={handleCompleteTrainingSession}
              onScoreTrainingSession={handleScoreTrainingSession}
              onPlanWeek={() => setIsCheckInOpen(true)}
              scoringSessionIds={scoringSessionIds}
              onReopenTrainingSession={handleReopenTrainingSession}
              onAssessTrainingSession={handleAssessTrainingSession}
              onEditTrainingSession={async (id, edit) => {
                const session = trainingSessions.find((x) => x.id === id);
                if (session) await applySessionEdit(session, edit);
              }}
            />
            </div>
            <div className={trainingView === 'log' ? '' : 'hidden xl:block'}>
            <TrainingLog
              sessions={trainingSessions}
              goals={goals}
              profile={profile}
              activities={activities}
              onOpenActivity={handleOpenActivity}
              onNavigateTab={setActiveTab}
              onCompleteTrainingSession={handleCompleteTrainingSession}
              onScoreTrainingSession={handleScoreTrainingSession}
              scoringSessionIds={scoringSessionIds}
              onReopenTrainingSession={handleReopenTrainingSession}
              onAssessTrainingSession={handleAssessTrainingSession}
            />
            </div>
            <section className={`space-y-3 ${trainingView === 'plan' ? '' : 'hidden xl:block'}`}>
              <div>
                <h2 className="text-lg font-bold text-white">Long-term plan</h2>
                <p className="hidden sm:block text-xs text-slate-400 mt-1">The phases and milestones leading to each active goal. Edit them on the Goals tab, or ask the coach to replan.</p>
              </div>
              <LongTermPlan
                goals={goals}
                currentCtl={pmcData[pmcData.length - 1]?.ctl}
                activities={activities}
                sessions={trainingSessions}
                profile={profile}
                onSuggestMetrics={handleSuggestMetrics}
                onSaveMetrics={handleSaveMetrics}
                onBackfillMetrics={handleBackfillMetrics}
                onPlanWithCoach={(goal) => {
                  setCoachFocus({ goalId: goal.id, prompt: `Plan the training phases and milestones leading up to "${goal.name}".` });
                  setActiveTab('coach');
                }}
              />
            </section>
          </div>
        )}

        {activeTab === 'profile' && profile && (
          <ProfilePage
            profile={profile}
            activities={activities}
            sessions={trainingSessions}
            pmc={pmcData}
            onOpenActivity={handleOpenActivity}
            onEditProfile={() => setIsProfileModalOpen(true)}
          />
        )}

        {activeTab === 'goals' && (
          <GoalsManager
            goals={goals}
            onAddGoal={handleAddGoal}
            onUpdateGoal={handleUpdateGoal}
            onCompleteGoal={handleCompleteGoal}
            onDeleteGoal={handleDeleteGoal}
            onDiscussGoal={(goal, prompt) => {
              setCoachFocus({ goalId: goal.id, prompt });
              setActiveTab('coach');
            }}
          />
        )}

        {activeTab === 'activities' && (
          <div className="space-y-6">
            <div className="flex items-center justify-between gap-3 border-b border-white/10 pb-3">
              <div>
                <h1 className="text-2xl font-extrabold text-white tracking-tight">Activities</h1>
                <p className="hidden sm:block text-xs text-slate-400">Road cycling, Zwift, skimo, backcountry and resort skiing, scrambles and weighted hikes</p>
              </div>
              <span className="shrink-0 text-xs font-mono text-cyan-400 bg-cyan-500/10 border border-cyan-500/20 px-3 py-1 rounded-full">
                {activities.length} recorded
              </span>
            </div>

            <details className="rounded-xl border border-white/10 bg-slate-900/40 px-3 py-2">
              <summary className="cursor-pointer select-none text-xs font-semibold text-slate-300 min-h-8 flex items-center">Elevation check <span className="ml-2 font-normal text-slate-500">fix overstated climbing</span></summary>
              <div className="mt-2"><ElevationCheckPanel activities={activities} onApply={handleApplyElevation} /></div>
            </details>
            <ActivityList
              activities={activities}
              profile={profile}
              intensityModel={intensityModel}
              onSelectActivity={handleOpenActivity}
              onDeleteActivity={handleDeleteActivity}
              bulkEstimate={bulkEstimate}
              onBulkEstimate={() => void handleBulkEstimate()}
              onCancelBulkEstimate={handleCancelBulkEstimate}
              onRoutePreview={handleRoutePreview}
              onScanEbikes={handleScanAllEbikes}
              isScanningEbikes={isScanningEbikes}
              onFixMovingTimes={handleFixAllMovingTimes}
              isFixingMovingTimes={isFixingMovingTimes}
            />
          </div>
        )}

        {activeTab === 'performance' && (
          <PerformancePage
            view={performanceView}
            onViewChange={setPerformanceView}
            heartRate={<HeartRateDistributionPage activities={activities} profile={profile} onOpenProfile={() => setIsProfileModalOpen(true)} />}
            power={
          <div className="space-y-6">
            <div className="border-b border-white/10 pb-4">
              <h1 className="text-xl sm:text-2xl font-extrabold text-white tracking-tight">Power curve</h1>
              <p className="text-xs text-slate-400">Peak power from your recorded activities, scaled for {formatLbFromKg(profile.weight_kg)} bodyweight</p>
            </div>

            <div className="glass-panel p-4 sm:p-6 rounded-2xl border-white/10 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                <h2 className="text-lg font-bold text-white flex items-center">
                  <Zap className="w-5 h-5 mr-2 text-amber-400" />
                  {powerCurveYear === 'all' ? 'Total Power Curve' : `${powerCurveYear} Power Curve`}
                </h2>
                <div className="flex items-center gap-3">
                  <label htmlFor="power-curve-year" className="text-xs text-slate-400">Period</label>
                  <select
                    id="power-curve-year"
                    value={powerCurveYear}
                    onChange={(event) => setPowerCurveYear(event.target.value === 'all' ? 'all' : Number(event.target.value))}
                    className="bg-slate-900 border border-white/10 rounded-lg px-3 py-2 text-sm text-white focus:border-amber-400 focus:outline-none"
                  >
                    <option value="all">All time</option>
                    {powerCurveYears.map((year) => <option key={year} value={year}>{year}</option>)}
                  </select>
                  <span className="text-xs font-bold text-amber-400 bg-amber-500/10 px-3 py-1.5 rounded-full border border-amber-500/20 whitespace-nowrap">
                    {profile.ftp}W FTP{profile.weight_kg > 0 ? ` (${(profile.ftp / profile.weight_kg).toFixed(2)} W/kg)` : ''}
                  </span>
                </div>
              </div>
              <p className="text-xs text-slate-400">{powerCurveActivityCount} of {powerCurveActivities.length} activities contain power data.</p>
              <details className="text-xs text-slate-400">
                <summary className="cursor-pointer select-none text-cyan-300 font-semibold min-h-8 flex items-center">How to read this</summary>
                <p className="mt-1">The amber line is your best effort at each duration. Mean and median show how your typical activity compares: each activity contributes its own best effort for that duration, and longer durations only include activities long enough to have one.</p>
              </details>
              <PowerCurveChart data={powerCurveData} />
            </div>

            {/* Peak Duration Cards */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {powerCurveData.map((pt) => (
                <div key={pt.label} className="glass-panel p-4 rounded-xl border-white/10 space-y-1">
                  <span className="text-xs text-slate-400 uppercase font-semibold">{pt.label} Peak Power</span>
                  <p className="text-xl font-extrabold text-white">{pt.watts} W</p>
                  <p className="text-xs text-amber-400 font-bold">{pt.wattsPerKg} W/kg</p>
                  {pt.sampleCount > 0 && (
                    <p className="text-[11px] text-slate-400">
                      Mean {pt.meanWatts} W · Median {pt.medianWatts} W
                      <span className="text-slate-500"> · {pt.sampleCount} {pt.sampleCount === 1 ? 'activity' : 'activities'}</span>
                    </p>
                  )}
                </div>
              ))}
            </div>
          </div>
            }
            travel={<TravelPaceView activities={activities} onOpenActivity={handleOpenActivity} onChangeSport={(id, sport) => handleUpdateActivity(id, { sport_type: sport })} />}
          />
        )}

        {activeTab === 'coach' && (
          <div className="flex flex-col gap-4">
            <div className="order-1 xl:order-1"><CoachBrief
              sessions={trainingSessions}
              activities={activities}
              pmc={pmcData}
              goals={goals}
              profile={profile}
              loadProfile={loadProfile}
              onPlanWeek={() => setIsCheckInOpen(true)}
              readiness={corosSnapshot}
              morning={Object.values(morningRecords).filter((r) => r.date === getLocalDateString())}
              onMorningDecision={(record, action) => void handleMorningDecision(record, action)}
              onNavigateTab={handleNavigate}
            /></div>
            <div className="order-3 xl:order-2"><CoachMemoryPanel memory={coachMemory} onChange={updateCoachMemory} /></div>
            <div className="order-2 xl:order-3"><AICoachPanel
              messages={coachMessages}
              syncStatus={isSupabaseConfigured ? chatSync : undefined}
              setMessages={setCoachMessages}
              trainingSessions={trainingSessions}
              onUpdateTrainingSession={handleUpdateTrainingSession}
              onPlanWeek={() => setIsCheckInOpen(true)}
              onAcceptProposedPlan={handleAcceptProposedPlan}
              onAcceptProposedGoal={handleAcceptProposedGoal}
              focusGoal={coachFocus ? goals.find((g) => g.id === coachFocus.goalId) ?? null : null}
              focusPrompt={coachFocus?.prompt}
              onClearFocus={() => setCoachFocus(null)}
              onFocusPromptConsumed={handleFocusPromptConsumed}
            /></div>

          </div>
        )}
      </main>

      {/* Activity Detail Modal */}
      <ActivityDetailModal
        activity={selectedActivity}
        onClose={() => setSelectedActivity(null)}
        onAssess={handleAssessActivity}
        onApplyElevation={handleApplyElevation}
        onUpdate={handleUpdateActivity}
        onDelete={handleDeleteActivity}
        allTags={collectTags(activities)}
        isAssessing={selectedActivity ? assessingIds.includes(selectedActivity.id) : false}
        assessmentError={selectedActivity ? assessmentErrors[selectedActivity.id] : undefined}
        profile={profile}
        onEstimate={(activity) => void handleEstimateActivity(activity)}
        isEstimating={selectedActivity ? estimatingIds.includes(selectedActivity.id) : false}
        estimateError={selectedActivity ? estimateErrors[selectedActivity.id] : undefined}
      />

      {/* Athlete Profile & Settings Modal */}
      {isProfileModalOpen && (
        <AthleteProfileModal
          profile={profile}
          needsSetup={profileNeedsSetup}
          onClose={() => { setIsProfileModalOpen(false); setProfileNeedsSetup(false); }}
          onSaveProfile={handleSaveProfile}
        />
      )}

      {/* Unified Data Sources Modal */}
      {isCheckInOpen && (
        <WeeklyCheckIn
          pmc={pmcData}
          goals={goals}
          sessions={trainingSessions}
          onGenerate={(checkIn, budget, note) => coachEngine.generateWeekPlan(checkIn, budget, note)}
          onAccept={handleAcceptWeekPlan}
          onClose={() => setIsCheckInOpen(false)}
        />
      )}
      <DataSyncModal
        isOpen={isStravaModalOpen}
        onClose={() => setIsStravaModalOpen(false)}
        onActivitiesImported={handleFitImport}
        onActivitiesUpdated={handleActivitiesUpdated}
        onActivitiesAdded={(added) => setActivities((previous) => [...added, ...previous])}
        initialTab={cameFromCoros ? 'coros' : undefined}
        corosSnapshot={corosSnapshot}
        onCorosSnapshot={setCorosSnapshot}
      />

      {/* Modern Footer */}
      <footer className="max-xl:hidden w-full border-t border-white/10 bg-slate-950/80 py-6 mt-12">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 flex flex-col md:flex-row items-center justify-between gap-4 text-xs text-slate-400">
          <div className="flex items-center space-x-2">
            <Mountain className="w-4 h-4 text-cyan-400" />
            <span className="font-bold text-slate-200">SUMMIT INTELLIGENCE</span>
            <span>— Multi-Sport Endurance & AI Coaching Platform</span>
          </div>

          <div className="flex items-center space-x-4">
            <span className="flex items-center text-slate-400">
              <span className="w-2 h-2 rounded-full bg-emerald-400 mr-1.5 animate-pulse" />
              Multi-sport training data
            </span>
          </div>
        </div>
      </footer>
    </div>
    </CoachMemoryContext.Provider>
  );
}
export default App;
