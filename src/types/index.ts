import type { GoalReadinessAssessment } from '../lib/goalReadiness';
import type { TrackingMetric } from '../lib/trackingMetrics';

export type SportType = 
  | 'cycling' 
  | 'zwift' 
  | 'skimo' 
  | 'backcountry_skiing' 
  | 'resort_skiing'
  | 'workout'
  | 'scrambling' 
  | 'weighted_hiking'
  | 'running';

export type GoalStatus = 'ACTIVE' | 'COMPLETED' | 'DEPRIORITIZED';

export interface MetricStreamPoint {
  time: number; // Seconds from start
  watts?: number;
  hr?: number;
  alt?: number; // Altitude in meters
  lat?: number;
  lng?: number;
  cadence?: number;
  speed?: number; // km/h
  grade?: number; // slope percentage
}

export interface ZoneDistribution {
  z1: number; // seconds
  z2: number;
  z3: number;
  z4: number;
  z5: number;
  z6?: number; // power only
  z7?: number; // power only
}

export interface Activity {
  id: string;
  strava_activity_id?: number;
  title: string;
  sport_type: SportType;
  start_date: string; // ISO date string
  duration_seconds: number;
  moving_time_seconds: number;
  distance_meters: number;
  total_elevation_gain_m: number;
  
  // Power & HR metrics
  avg_power?: number;
  max_power?: number;
  normalized_power?: number;
  intensity_factor?: number;
  training_stress_score?: number;
  avg_hr?: number;
  max_hr?: number;
  avg_cadence?: number;
  max_speed_kmh?: number;
  avg_vam_mh?: number; // Vertical Ascent Rate (m/h)
  
  // Time in zones
  time_in_hr_zones?: ZoneDistribution;
  time_in_power_zones?: ZoneDistribution;
  
  // Stream data & maps
  map_summary_polyline?: string;
  streams_data?: MetricStreamPoint[];
  power_curve_best_efforts?: Record<string, number>;
  
  // Equipment & Notes
  gear_notes?: string;
  pack_weight_kg?: number;
  perceived_exertion?: number; // 1-10
  knee_discomfort_level?: number; // 0-10

  // AI coach assessment of how this activity fits the plan and goals (saved with the activity)
  coach_assessment?: string;
  coach_assessment_at?: string;

  // Athlete-defined labels, filterable in the activities tab
  tags?: string[];

  // Free-text description of the effort (pack weight, RPE, conditions...). Used to estimate
  // training load for activities that have no power data.
  effort_notes?: string;
  // AI estimate of the activity's training load, derived from the notes and recorded data
  estimated_tss?: number;
  estimated_if?: number;
  tss_source?: 'ai';
  tss_confidence?: 'low' | 'medium' | 'high';
  tss_rationale?: string;
  tss_estimated_at?: string;
}

export interface AthleteProfile {
  id: string;
  full_name: string;
  avatar_url?: string;
  ftp: number; // e.g. 285W
  max_hr: number; // e.g. 192 BPM
  lthr: number; // e.g. 172 BPM
  weight_kg: number; // e.g. 70.5 kg
  /** For the resting-calorie estimate (Mifflin-St Jeor) */
  height_cm?: number | null;
  birth_year?: number | null;
  sex?: 'male' | 'female' | null;
  /** The athlete's own notes about themselves (injuries, history, constraints, preferences) for the coach */
  notes?: string;
}

export interface PeriodizationPhase {
  name: string;
  focus: string;
  weeks: number;
  target_ctl?: number;
  status?: 'UPCOMING' | 'CURRENT' | 'COMPLETED';
}

export interface GoalMilestone {
  title: string;
  target_date?: string;
  target_metric?: string;
  completed?: boolean;
}

export interface Goal {
  id: string;
  name: string;
  sport_type: SportType | 'general';
  target_date?: string; // Optional (YYYY-MM-DD)
  timeframe_text?: string; // e.g. "Spring 2027", "Next Season", "Flexible"
  objective_summary: string; // High level text objective e.g. "Car-to-car single day push on Mt Baker"
  target_distance_km?: number;
  target_elevation_m?: number;
  target_power_watts?: number;
  notes?: string;
  priority: 'A_RACE' | 'B_RACE' | 'TRAINING_MILESTONE';
  status: GoalStatus;
  completed_at?: string;
  debrief_notes?: string;
  creator?: 'athlete' | 'coach';
  periodization_phases?: PeriodizationPhase[];
  milestones?: GoalMilestone[];
  /** Latest on-request coach assessment of readiness for this goal (stored with the goal) */
  readiness_assessment?: GoalReadinessAssessment | null;
  /** Weekly metrics the coach chose for this goal, each with a target (measured from the athlete's activities) */
  tracking_metrics?: TrackingMetric[] | null;
}

export type TrainingSessionStatus = 'PROPOSED' | 'ACCEPTED' | 'COMPLETED' | 'DECLINED';

export interface TrainingSession {
  id: string;
  week_start_date: string;
  session_date: string;
  title: string;
  sport_type: SportType;
  duration_minutes: number;
  focus: string;
  details: string;
  target_tss?: number;
  /** Which goal and weekly-contract item this session serves, written "<goal name>: <metric name>" */
  purpose?: string | null;
  status: TrainingSessionStatus;
  /** Activities the athlete linked when marking the session complete */
  completed_activity_ids?: string[];
  /** AI coach assessment of the completed session, written from the linked activities */
  coach_assessment?: string;
  coach_assessment_at?: string;
  /** The athlete's own notes on how the session went, written when marking it complete */
  completion_notes?: string;
  /** Software verdict on how the linked activities matched the plan (no AI), written when the session is completed */
  auto_score?: SessionScore;
}

export type ScoreStatus = 'met' | 'partial' | 'missed' | 'info';

export interface ScoreItem {
  label: string;
  status: ScoreStatus;
  detail: string;
}

export interface SessionScore {
  v: number;
  verdict: 'on_plan' | 'partly' | 'off_plan' | 'unmeasured';
  headline: string;
  items: ScoreItem[];
  at: string;
  /** The activities this score was computed from, so a changed link list can be told from a current score */
  activity_ids: string[];
}

export interface PMCDayPoint {
  date: string; // YYYY-MM-DD
  ctl: number; // Chronic Training Load (42d exponential avg - Fitness)
  atl: number; // Acute Training Load (7d exponential avg - Fatigue)
  tsb: number; // Training Stress Balance (CTL - ATL - Form)
  tss: number; // Daily accumulated TSS
}

export interface PowerCurvePoint {
  durationSeconds: number;
  label: string;
  /** Best effort at this duration across all activities (the classic power curve) */
  watts: number;
  wattsPerKg: number;
  /** Distribution of each activity's own best effort at this duration */
  meanWatts: number;
  meanWattsPerKg: number;
  medianWatts: number;
  medianWattsPerKg: number;
  /** Number of activities with power data long enough to have an effort at this duration */
  sampleCount: number;
}

export interface AICoachToolCall {
  toolName: string;
  args: Record<string, any>;
  result?: any;
}

export interface ProposedPlanAction {
  type: 'CREATE' | 'UPDATE' | 'REPLACE_WEEK' | 'DELETE';
  sessions: TrainingSession[];
  weekStartDate?: string;
  summary?: string;
  isAccepted?: boolean;
  isDeclined?: boolean;
}

export interface ProposedGoalAction {
  goal: Goal;
  /** Set when the coach is replanning an existing goal rather than proposing a new one */
  updatesGoalId?: string;
  summary?: string;
  isAccepted?: boolean;
  isDeclined?: boolean;
}

export interface AICoachMessage {
  id: string;
  sender: 'user' | 'coach' | 'system';
  text: string;
  timestamp: string;
  toolCalls?: AICoachToolCall[];
  isThinking?: boolean;
  proposedPlan?: ProposedPlanAction;
  proposedGoal?: ProposedGoalAction;
}

export interface StravaConnectState {
  isConnected: boolean;
  athleteName?: string;
  lastSyncedAt?: string;
  accessToken?: string;
}

/** One AI model call as the coach server reports it: sizes and counts, never prompt text. */
export interface LlmUsageRecord {
  mode: string;
  tier: 'main' | 'filter';
  provider: 'gemini' | 'claude' | 'claude-code';
  model: string;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  prompt_chars: number;
  latency_ms: number;
  ok: boolean;
  /** The full request and reply, for debugging prompts; present only when payload logging is on */
  system_text?: string;
  user_text?: string;
  history_text?: string;
  response_text?: string;
}
