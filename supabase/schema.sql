-- =========================================================
-- Summit Multi-Sport Training Intelligence Database Schema
-- Supabase / PostgreSQL Schema Definition
-- =========================================================

-- Enable UUID extension
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- ---------------------------------------------------------
-- 1. PROFILES TABLE
-- ---------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
  full_name TEXT NOT NULL DEFAULT '',
  avatar_url TEXT,
  ftp INTEGER NOT NULL DEFAULT 0, -- Functional Threshold Power (Watts), supplied by the athlete
  max_hr INTEGER NOT NULL DEFAULT 0, -- Max Heart Rate (BPM)
  lthr INTEGER NOT NULL DEFAULT 0, -- Lactate Threshold HR (BPM)
  weight_kg NUMERIC(5,2) NOT NULL DEFAULT 0,

  -- The athlete's own notes about themselves, for the coach
  notes TEXT,

  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Existing databases: add `notes` and fold the old injury_notes / recovery_routines columns into it once.
-- (Those two columns are no longer used by the app; they are left in place so nothing is lost.)
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS notes TEXT;
-- Height, birth year and sex for the daily calorie-burn estimate on the Profile page
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS height_cm NUMERIC;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS birth_year INTEGER;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS sex TEXT CHECK (sex IN ('male', 'female'));

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'profiles' AND column_name = 'injury_notes'
  ) THEN
    UPDATE public.profiles
    SET notes = NULLIF(concat_ws(
      E'\n',
      CASE WHEN COALESCE(array_length(injury_notes, 1), 0) > 0
           THEN 'Injuries / health: ' || array_to_string(injury_notes, '; ') END,
      NULLIF(recovery_routines->>'wednesday', ''),
      NULLIF(recovery_routines->>'sunday', '')
    ), '')
    WHERE notes IS NULL;
  END IF;
END $$;

-- ---------------------------------------------------------
-- 2. TARGET GOALS TABLE
-- ---------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.goals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES public.profiles(id) ON DELETE CASCADE,
  name TEXT NOT NULL, -- e.g. "Mount Baker Hill Climb"
  sport_type TEXT NOT NULL DEFAULT 'general', -- 'cycling', 'skimo', 'scrambling', 'weighted_hiking', 'general'
  target_date DATE, -- Optional target date
  timeframe_text TEXT, -- e.g. "Spring 2027", "Next Season", "Flexible"
  objective_summary TEXT NOT NULL, -- High-level text objective (e.g. "Car-to-car single day push on Mt Baker")
  target_distance_km NUMERIC(10,2),
  target_elevation_m NUMERIC(10,2),
  target_power_watts INTEGER,
  notes TEXT,
  priority TEXT CHECK (priority IN ('A_RACE', 'B_RACE', 'TRAINING_MILESTONE')) DEFAULT 'A_RACE',
  status TEXT CHECK (status IN ('ACTIVE', 'COMPLETED', 'DEPRIORITIZED')) DEFAULT 'ACTIVE',
  completed_at TIMESTAMPTZ,
  debrief_notes TEXT,
  creator TEXT CHECK (creator IN ('athlete', 'coach')), -- who proposed the goal
  periodization_phases JSONB, -- [{ name, focus, weeks, target_ctl, status }]
  milestones JSONB, -- [{ title, target_date, target_metric, completed }]
  readiness_assessment JSONB, -- latest on-request coach assessment of readiness for this goal
  tracking_metrics JSONB, -- weekly metrics the coach chose for this goal, each with a target
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Columns added after the first release (safe to re-run on an existing database)
ALTER TABLE public.goals
  ADD COLUMN IF NOT EXISTS creator TEXT CHECK (creator IN ('athlete', 'coach')),
  ADD COLUMN IF NOT EXISTS periodization_phases JSONB,
  ADD COLUMN IF NOT EXISTS milestones JSONB,
  ADD COLUMN IF NOT EXISTS readiness_assessment JSONB,
  ADD COLUMN IF NOT EXISTS tracking_metrics JSONB;

-- Multi-week goals can total more than 9,999 km / m, which overflowed NUMERIC(6,2)
ALTER TABLE public.goals
  ALTER COLUMN target_distance_km TYPE NUMERIC(10,2),
  ALTER COLUMN target_elevation_m TYPE NUMERIC(10,2);

-- ---------------------------------------------------------
-- 3. ACTIVITIES TABLE
-- ---------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.activities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES public.profiles(id) ON DELETE CASCADE,
  strava_activity_id BIGINT UNIQUE,
  title TEXT NOT NULL,
  sport_type TEXT NOT NULL CHECK (
    sport_type IN ('cycling', 'zwift', 'skimo', 'backcountry_skiing', 'resort_skiing', 'scrambling', 'weighted_hiking', 'running', 'workout')
  ),
  start_date TIMESTAMPTZ NOT NULL,
  duration_seconds INTEGER NOT NULL,
  moving_time_seconds INTEGER NOT NULL,
  distance_meters NUMERIC(10,2) NOT NULL,
  total_elevation_gain_m NUMERIC(8,2) NOT NULL,
  
  -- Metrics
  avg_power INTEGER,
  max_power INTEGER,
  normalized_power INTEGER, -- NP (30s rolling algorithm)
  intensity_factor NUMERIC(4,3), -- IF = NP / FTP
  training_stress_score NUMERIC(6,2), -- TSS
  avg_hr INTEGER,
  max_hr INTEGER,
  avg_cadence INTEGER,
  max_speed_kmh NUMERIC(5,2),
  avg_vam_mh NUMERIC(6,2), -- Vertical Ascent Rate (meters/hour)
  
  -- Detailed Zones JSONB
  time_in_hr_zones JSONB, -- { "z1": 600, "z2": 1800, "z3": 1200, "z4": 600, "z5": 0 }
  time_in_power_zones JSONB, -- { "z1": 300, "z2": 1500, "z3": 1200, "z4": 900, "z5": 300, "z6": 0, "z7": 0 }
  power_curve_best_efforts JSONB, -- Best average watts by duration in seconds
  
  -- Route geometry polyline (encoded or array)
  map_summary_polyline TEXT,
  
  -- Time-series Metric Streams (JSONB array or reference)
  -- Schema: [{ "time": 0, "watts": 180, "hr": 135, "alt": 450, "lat": 48.775, "lng": -121.815, "cadence": 85, "speed": 6.2 }, ...]
  streams_data JSONB,
  
  -- Athlete Notes / Gear
  gear_notes TEXT,
  pack_weight_kg NUMERIC(4,2), -- For weighted hiking/scrambling/skimo
  perceived_exertion INTEGER CHECK (perceived_exertion BETWEEN 1 AND 10),
  knee_discomfort_level INTEGER CHECK (knee_discomfort_level BETWEEN 0 AND 10), -- null = not rated (never default to 0: unrated would read as pain-free)

  -- AI coach assessment of how the activity fits the plan and goals
  coach_assessment TEXT,
  coach_assessment_at TIMESTAMPTZ,

  -- Athlete-defined tags
  tags TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],

  -- Effort description and the AI training-load estimate derived from it
  effort_notes TEXT,
  estimated_tss NUMERIC(7,2),
  estimated_if NUMERIC(4,3),
  tss_source TEXT,
  tss_confidence TEXT,
  tss_rationale TEXT,
  tss_estimated_at TIMESTAMPTZ,
  
  created_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE public.activities
  ADD COLUMN IF NOT EXISTS power_curve_best_efforts JSONB,
  ADD COLUMN IF NOT EXISTS coach_assessment TEXT,
  ADD COLUMN IF NOT EXISTS coach_assessment_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS effort_notes TEXT,
  ADD COLUMN IF NOT EXISTS estimated_tss NUMERIC(7,2),
  ADD COLUMN IF NOT EXISTS estimated_if NUMERIC(4,3),
  ADD COLUMN IF NOT EXISTS tss_source TEXT,
  ADD COLUMN IF NOT EXISTS tss_confidence TEXT,
  ADD COLUMN IF NOT EXISTS tss_rationale TEXT,
  ADD COLUMN IF NOT EXISTS tss_estimated_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS public.training_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  week_start_date DATE NOT NULL,
  session_date DATE NOT NULL,
  title TEXT NOT NULL,
  sport_type TEXT NOT NULL CHECK (
    sport_type IN ('cycling', 'zwift', 'skimo', 'backcountry_skiing', 'resort_skiing', 'scrambling', 'weighted_hiking', 'running', 'workout')
  ),
  duration_minutes INTEGER NOT NULL CHECK (duration_minutes > 0),
  focus TEXT NOT NULL,
  details TEXT NOT NULL,
  target_tss INTEGER CHECK (target_tss >= 0),
  status TEXT NOT NULL DEFAULT 'PROPOSED' CHECK (
    status IN ('PROPOSED', 'ACCEPTED', 'COMPLETED', 'DECLINED')
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Activities linked to a planned session when the athlete marks it complete, and the coach's assessment of it
ALTER TABLE public.training_sessions
  ADD COLUMN IF NOT EXISTS completed_activity_ids JSONB NOT NULL DEFAULT '[]'::JSONB,
  ADD COLUMN IF NOT EXISTS coach_assessment TEXT,
  ADD COLUMN IF NOT EXISTS coach_assessment_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS auto_score JSONB,
  ADD COLUMN IF NOT EXISTS completion_notes TEXT;

-- What a planned session is for: "<goal name>: <weekly contract item>", shown on the session and matched in the This week panel
ALTER TABLE public.training_sessions ADD COLUMN IF NOT EXISTS purpose TEXT;

-- Knee rating: "not rated" must be null, not 0. Older databases defaulted every activity to 0, so those zeros are unrated
-- (only run the UPDATE once, on an account that has never set a knee rating on purpose).
ALTER TABLE public.activities ALTER COLUMN knee_discomfort_level DROP DEFAULT;
-- UPDATE public.activities SET knee_discomfort_level = NULL WHERE knee_discomfort_level = 0;

-- Munter travel parameters (climb / descent / flat pace) estimated per hiking or ski activity
ALTER TABLE public.activities
  ADD COLUMN IF NOT EXISTS munter JSONB;

-- Resort (lift-served) skiing is its own sport, separate from backcountry skiing. Existing databases need the
-- allowed list widened; this is safe to run more than once.
ALTER TABLE public.activities DROP CONSTRAINT IF EXISTS activities_sport_type_check;
ALTER TABLE public.activities ADD CONSTRAINT activities_sport_type_check CHECK (
  sport_type IN ('cycling', 'zwift', 'skimo', 'backcountry_skiing', 'resort_skiing', 'scrambling', 'weighted_hiking', 'running', 'workout')
);
ALTER TABLE public.training_sessions DROP CONSTRAINT IF EXISTS training_sessions_sport_type_check;
ALTER TABLE public.training_sessions ADD CONSTRAINT training_sessions_sport_type_check CHECK (
  sport_type IN ('cycling', 'zwift', 'skimo', 'backcountry_skiing', 'resort_skiing', 'scrambling', 'weighted_hiking', 'running', 'workout')
);

-- One row per athlete holding the AI coach chat, so it follows them across devices
CREATE TABLE IF NOT EXISTS public.coach_chats (
  user_id UUID PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  messages JSONB NOT NULL DEFAULT '[]'::JSONB,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- What the coach remembers about the athlete: durable notes and the findings of recent assessments
ALTER TABLE public.coach_chats ADD COLUMN IF NOT EXISTS memory JSONB;

-- Per-athlete connections to other services (the Intervals.icu API key), kept apart from `profiles` so a
-- secret never travels with the profile data the app and the AI coach read.
CREATE TABLE IF NOT EXISTS public.integration_settings (
  user_id UUID PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  intervals_api_key TEXT,
  intervals_auto BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- The coach's settings on the account, so every device the athlete signs in on uses the same AI and key. The Anthropic
-- key is stored as plain text, protected by the row-level security below (only the athlete can read it), exactly like the
-- Intervals.icu key. coach_settings_at says when they were last saved, so the newest copy wins.
ALTER TABLE public.integration_settings
  ADD COLUMN IF NOT EXISTS coach_provider TEXT,
  ADD COLUMN IF NOT EXISTS coach_claude_model TEXT,
  ADD COLUMN IF NOT EXISTS anthropic_api_key TEXT,
  ADD COLUMN IF NOT EXISTS anthropic_workspace_id TEXT,
  ADD COLUMN IF NOT EXISTS coach_settings_at TIMESTAMPTZ;

-- The COROS connection (sign-in tokens), kept on the account so every device is connected. Plain text like the other keys
-- here, readable only by the athlete through the row-level security below; coros_connection_at says when it was last saved.
ALTER TABLE public.integration_settings
  ADD COLUMN IF NOT EXISTS coros_connection JSONB,
  ADD COLUMN IF NOT EXISTS coros_connection_at TIMESTAMPTZ;

-- One row per AI model call (sizes, counts and the full prompt/reply text), so the athlete can see what the coach costs
-- and which features are worth replacing with plain algorithms.
CREATE TABLE IF NOT EXISTS public.llm_usage (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  mode TEXT NOT NULL,
  tier TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  prompt_chars INTEGER,
  latency_ms INTEGER,
  ok BOOLEAN NOT NULL DEFAULT TRUE,
  system_text TEXT,
  user_text TEXT,
  history_text TEXT,
  response_text TEXT
);
-- The full request and reply of each call, to debug prompts and see what is worth trimming (older tables get the columns here)
ALTER TABLE public.llm_usage ADD COLUMN IF NOT EXISTS system_text TEXT;
ALTER TABLE public.llm_usage ADD COLUMN IF NOT EXISTS user_text TEXT;
ALTER TABLE public.llm_usage ADD COLUMN IF NOT EXISTS history_text TEXT;
ALTER TABLE public.llm_usage ADD COLUMN IF NOT EXISTS response_text TEXT;
CREATE INDEX IF NOT EXISTS idx_llm_usage_user_date ON public.llm_usage (user_id, created_at DESC);

-- Small pieces of state the app and the home service (service/) both need: daily readiness readings, what the
-- morning check changed (with the original, for undo), its once-a-day marker and its auto-apply setting.
CREATE TABLE IF NOT EXISTS public.athlete_state (
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, key)
);
ALTER TABLE public.athlete_state ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can manage own athlete state" ON public.athlete_state;

-- ---------------------------------------------------------
-- INDEXES FOR PERFORMANCE
-- ---------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_activities_user_date ON public.activities (user_id, start_date DESC);
CREATE INDEX IF NOT EXISTS idx_activities_sport ON public.activities (sport_type);
CREATE INDEX IF NOT EXISTS idx_goals_date ON public.goals (target_date);
CREATE INDEX IF NOT EXISTS idx_training_sessions_user_date ON public.training_sessions (user_id, session_date);

-- ---------------------------------------------------------
-- ROW LEVEL SECURITY (RLS) POLICIES
-- ---------------------------------------------------------
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.goals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.activities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.training_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.coach_chats ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.integration_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.llm_usage ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own profile" ON public.profiles;
DROP POLICY IF EXISTS "Users can view own goals" ON public.goals;
DROP POLICY IF EXISTS "Users can view own activities" ON public.activities;
DROP POLICY IF EXISTS "Anonymous users can insert unowned activities" ON public.activities;
DROP POLICY IF EXISTS "Users can insert own goals" ON public.goals;
DROP POLICY IF EXISTS "Users can update own goals" ON public.goals;
DROP POLICY IF EXISTS "Users can delete own goals" ON public.goals;
DROP POLICY IF EXISTS "Users can view own activities" ON public.activities;
DROP POLICY IF EXISTS "Users can insert own activities" ON public.activities;
DROP POLICY IF EXISTS "Users can update own activities" ON public.activities;
DROP POLICY IF EXISTS "Users can delete own activities" ON public.activities;
DROP POLICY IF EXISTS "Users can insert own profile" ON public.profiles;
DROP POLICY IF EXISTS "Users can update own profile" ON public.profiles;
DROP POLICY IF EXISTS "Users can view own training sessions" ON public.training_sessions;
DROP POLICY IF EXISTS "Users can insert own training sessions" ON public.training_sessions;
DROP POLICY IF EXISTS "Users can update own training sessions" ON public.training_sessions;
DROP POLICY IF EXISTS "Users can delete own training sessions" ON public.training_sessions;
DROP POLICY IF EXISTS "Users can view own coach chat" ON public.coach_chats;
DROP POLICY IF EXISTS "Users can insert own coach chat" ON public.coach_chats;
DROP POLICY IF EXISTS "Users can update own coach chat" ON public.coach_chats;
DROP POLICY IF EXISTS "Users can view own llm usage" ON public.llm_usage;
DROP POLICY IF EXISTS "Users can insert own llm usage" ON public.llm_usage;
DROP POLICY IF EXISTS "Users can view own integration settings" ON public.integration_settings;
DROP POLICY IF EXISTS "Users can insert own integration settings" ON public.integration_settings;
DROP POLICY IF EXISTS "Users can update own integration settings" ON public.integration_settings;

CREATE OR REPLACE FUNCTION public.current_profile_id()
RETURNS UUID
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT id FROM public.profiles WHERE user_id = auth.uid() LIMIT 1
$$;

REVOKE ALL ON FUNCTION public.current_profile_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.current_profile_id() TO authenticated;

CREATE POLICY "Users can view own profile" ON public.profiles
  FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY "Users can insert own profile" ON public.profiles
  FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
CREATE POLICY "Users can update own profile" ON public.profiles
  FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());

CREATE POLICY "Users can view own goals" ON public.goals
  FOR SELECT TO authenticated USING (user_id = (SELECT public.current_profile_id()));
CREATE POLICY "Users can insert own goals" ON public.goals
  FOR INSERT TO authenticated WITH CHECK (user_id = (SELECT public.current_profile_id()));
CREATE POLICY "Users can update own goals" ON public.goals
  FOR UPDATE TO authenticated USING (user_id = (SELECT public.current_profile_id()))
  WITH CHECK (user_id = (SELECT public.current_profile_id()));
CREATE POLICY "Users can delete own goals" ON public.goals
  FOR DELETE TO authenticated USING (user_id = (SELECT public.current_profile_id()));

CREATE POLICY "Users can view own activities" ON public.activities
  FOR SELECT TO authenticated USING (user_id = (SELECT public.current_profile_id()));
CREATE POLICY "Users can insert own activities" ON public.activities
  FOR INSERT TO authenticated WITH CHECK (user_id = (SELECT public.current_profile_id()));
CREATE POLICY "Users can update own activities" ON public.activities
  FOR UPDATE TO authenticated USING (user_id = (SELECT public.current_profile_id()))
  WITH CHECK (user_id = (SELECT public.current_profile_id()));
CREATE POLICY "Users can delete own activities" ON public.activities
  FOR DELETE TO authenticated USING (user_id = (SELECT public.current_profile_id()));

CREATE POLICY "Users can view own training sessions" ON public.training_sessions
  FOR SELECT TO authenticated USING (user_id = (SELECT public.current_profile_id()));
CREATE POLICY "Users can insert own training sessions" ON public.training_sessions
  FOR INSERT TO authenticated WITH CHECK (user_id = (SELECT public.current_profile_id()));
CREATE POLICY "Users can update own training sessions" ON public.training_sessions
  FOR UPDATE TO authenticated USING (user_id = (SELECT public.current_profile_id()))
  WITH CHECK (user_id = (SELECT public.current_profile_id()));
CREATE POLICY "Users can delete own training sessions" ON public.training_sessions
  FOR DELETE TO authenticated USING (user_id = (SELECT public.current_profile_id()));

CREATE POLICY "Users can view own coach chat" ON public.coach_chats
  FOR SELECT TO authenticated USING (user_id = (SELECT public.current_profile_id()));
CREATE POLICY "Users can insert own coach chat" ON public.coach_chats
  FOR INSERT TO authenticated WITH CHECK (user_id = (SELECT public.current_profile_id()));
CREATE POLICY "Users can update own coach chat" ON public.coach_chats
  FOR UPDATE TO authenticated USING (user_id = (SELECT public.current_profile_id()))
  WITH CHECK (user_id = (SELECT public.current_profile_id()));
GRANT SELECT, INSERT, UPDATE ON public.coach_chats TO authenticated;

CREATE POLICY "Users can view own llm usage" ON public.llm_usage
  FOR SELECT TO authenticated USING (user_id = (SELECT public.current_profile_id()));
CREATE POLICY "Users can insert own llm usage" ON public.llm_usage
  FOR INSERT TO authenticated WITH CHECK (user_id = (SELECT public.current_profile_id()));
GRANT SELECT, INSERT ON public.llm_usage TO authenticated;

CREATE POLICY "Users can view own integration settings" ON public.integration_settings
  FOR SELECT TO authenticated USING (user_id = (SELECT public.current_profile_id()));
CREATE POLICY "Users can insert own integration settings" ON public.integration_settings
  FOR INSERT TO authenticated WITH CHECK (user_id = (SELECT public.current_profile_id()));
CREATE POLICY "Users can update own integration settings" ON public.integration_settings
  FOR UPDATE TO authenticated USING (user_id = (SELECT public.current_profile_id()))
  WITH CHECK (user_id = (SELECT public.current_profile_id()));
GRANT SELECT, INSERT, UPDATE ON public.integration_settings TO authenticated;

CREATE POLICY "Users can manage own athlete state" ON public.athlete_state
  FOR ALL TO authenticated USING (user_id = (SELECT public.current_profile_id()))
  WITH CHECK (user_id = (SELECT public.current_profile_id()));
GRANT SELECT, INSERT, UPDATE, DELETE ON public.athlete_state TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.handle_new_auth_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.profiles (user_id, full_name, avatar_url)
  VALUES (
    NEW.id,
    COALESCE(
      NULLIF(NEW.raw_user_meta_data->>'full_name', ''),
      NULLIF(NEW.raw_user_meta_data->>'name', ''),
      NULLIF(split_part(COALESCE(NEW.email, ''), '@', 1), ''),
      'Endurance Athlete'
    ),
    COALESCE(NEW.raw_user_meta_data->>'avatar_url', NEW.raw_user_meta_data->>'picture')
  )
  ON CONFLICT (user_id) DO NOTHING;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_auth_user();

NOTIFY pgrst, 'reload schema';
