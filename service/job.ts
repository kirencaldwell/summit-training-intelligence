import { coachEngine } from '../src/lib/ai/coachEngine';
import { getCoachSettings, saveCoachSettings } from '../src/lib/coachSettings';
import { isCorosConnected, syncCorosConnection } from '../src/lib/coros';
import {
  assessReadiness, morningAutoApply, morningCheckedToday, recordFor, sessionEdit, sessionsForToday,
  type MorningRecord, type ReadinessAssessment, type SessionEdit,
} from '../src/lib/morningCheck';
import { runMorning } from '../src/lib/morningRun';
import { hasLastNight, readSnapshots, refreshReadiness, snapshotFor, type ReadinessSnapshot } from '../src/lib/readiness';
import { saveDailyMessage, type DailyMessage } from '../src/lib/dailyMessage';
import { shareRecord, syncMorningState } from '../src/lib/sharedState';
import { dataService, supabase } from '../src/lib/supabase';
import { getLocalDateString } from '../src/lib/trainingSessions';
import type { TrainingSession } from '../src/types';
import { config } from './config';
import { morningNote, type Note } from './message';

export const status = {
  lastAttempt: '' as string,
  lastResult: 'No attempt yet.',
  lastError: '',
  notifiedOn: '',
};

/** Sends the notification; tapping it opens the day's message in the app, which is saved first so it is there. */
export async function notify({ daily, ...note }: Note & { daily?: DailyMessage }): Promise<void> {
  if (daily) await saveDailyMessage(daily).catch((err) => console.warn('The message could not be saved for the app:', err.message));
  if (!config.webhookUrl) throw new Error('HA_WEBHOOK_URL is not set.');
  const res = await fetch(config.webhookUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...note, url: `${config.appUrl}/#/today` }), signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Home Assistant answered HTTP ${res.status}.`);
}

let signedIn = false;
/** The service key sees every account, so the service picks its one athlete and the app's queries filter by them. */
export async function signIn() {
  if (signedIn) return;
  if (!supabase) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are not set.');
  let query = supabase.from('profiles').select('user_id').not('user_id', 'is', null);
  if (config.userId) query = query.eq('user_id', config.userId);
  const { data, error } = await query;
  if (error) throw new Error(`Supabase: ${error.message}`);
  if (data.length !== 1) throw new Error(data.length === 0 ? 'No matching athlete profile was found.' : 'There are several accounts: set SERVICE_USER_ID.');
  dataService.setAuthenticatedUser({ id: data[0].user_id } as Parameters<typeof dataService.setAuthenticatedUser>[0]);
  signedIn = true;
}

/** The Claude model chosen in the app (or on this machine), for Claude Code to use. No API key is involved. */
async function useCoach() {
  const account = await dataService.getCoachIntegration();
  // Kept in this process only. The app's request code wants a key for Claude; this placeholder never leaves the process
  saveCoachSettings({
    provider: 'claude',
    claudeModel: config.claudeModel || account?.claude_model || getCoachSettings().claudeModel,
    anthropicKey: 'claude-code',
  });
}

async function applyEdit(session: TrainingSession, edit: SessionEdit) {
  // Read again: the athlete may have changed or finished the session while the coach was writing
  const current = (await dataService.getTrainingSessions()).find((s) => s.id === session.id);
  if (!current || current.status !== 'ACCEPTED' || JSON.stringify(sessionEdit(current)) !== JSON.stringify(sessionEdit(session))) {
    throw new Error('The session changed while the check was running.');
  }
  await dataService.saveTrainingSessions([{ ...current, ...edit }]);
}

/** The notification, with the coach's points to consider. They are an extra: without them it is still sent. */
async function compose(input: Omit<Parameters<typeof morningNote>[0], 'considerations'>): Promise<ReturnType<typeof morningNote>> {
  let considerations: string[] = [];
  try {
    await useCoach();
    const { assessment, snapshot } = input;
    considerations = await coachEngine.morningConsiderations(
      input.today,
      assessment && snapshot ? { level: assessment.level, reasons: assessment.reasons, figures: snapshot.facts } : undefined,
      input.records,
    );
  } catch (err) {
    console.warn('No points to consider today:', err instanceof Error ? err.message : err);
  }
  return morningNote({ ...input, considerations });
}

/** Today's notification as it would read now, from the reading already saved. Changes nothing and leaves the day open. */
export async function preview(): Promise<Note> {
  await signIn();
  const today = getLocalDateString();
  await syncMorningState(today);
  const sessions = await dataService.getTrainingSessions();
  const records = sessions.map((s) => recordFor(s.id, today)).filter((r): r is MorningRecord => Boolean(r));
  const snapshot = snapshotFor(today);
  const assessment = snapshot ? assessReadiness(snapshot.facts, Object.values(readSnapshots()), today) : undefined;
  const note = await compose({ today, sessions, records, snapshot, assessment });
  const title = `[Preview] ${note.title}`;
  const sent = { ...note, title, daily: { ...note.daily, title } };
  await notify(sent);
  return sent;
}

async function saveRecord(record: MorningRecord) {
  if (!(await shareRecord(record))) throw new Error('The change could not be recorded on the account.');
}

type Result =
  | { state: 'wait'; why: string }
  | { state: 'notify'; note: ReturnType<typeof morningNote> };

async function check(today: string, pastDeadline: boolean): Promise<Result> {
  await signIn();
  const rows = await dataService.getAthleteState();
  if (!rows) throw new Error('The athlete_state table is missing: run the new part of supabase/schema.sql.');
  if (rows.some((r) => r.key === `service_notified:${today}`)) {
    status.notifiedOn = today;
    return { state: 'wait', why: 'Today\'s notification has already been sent.' };
  }
  await syncMorningState(today);
  const todaysRecords = async () => {
    const sessions = await dataService.getTrainingSessions();
    return { sessions, records: sessions.map((s) => recordFor(s.id, today)).filter((r): r is MorningRecord => Boolean(r)) };
  };
  const problem = async (why: string, snapshot?: ReadinessSnapshot): Promise<Result> => {
    if (!pastDeadline) return { state: 'wait', why };
    return { state: 'notify', note: await compose({ today, ...(await todaysRecords()), snapshot, problem: why, dryRun: config.dryRun }) };
  };

  if (morningCheckedToday(today)) {
    // The app got there first: report what it did
    const snapshot = snapshotFor(today);
    const assessment = snapshot ? assessReadiness(snapshot.facts, Object.values(readSnapshots()), today) : undefined;
    return { state: 'notify', note: await compose({ today, ...(await todaysRecords()), snapshot, assessment }) };
  }

  await syncCorosConnection();
  if (!isCorosConnected()) return problem('COROS is not connected. Connect it in the app.');
  const snapshot = await refreshReadiness(today);
  if (!hasLastNight(snapshot.facts)) return problem('COROS has no sleep or HRV for last night yet. Sync your watch.', snapshot);
  await useCoach();
  const sessions = await dataService.getTrainingSessions();
  const propose = (session: TrainingSession, assessment: ReadinessAssessment) => coachEngine.proposeMorningEdit(session, snapshot.facts, assessment);

  if (config.dryRun) {
    const assessment = assessReadiness(snapshot.facts, Object.values(readSnapshots()), today);
    if (assessment.level === 'unknown') return problem('too little sleep and recovery data to judge.', snapshot);
    const records: MorningRecord[] = [];
    if (assessment.level !== 'good') {
      for (const session of sessionsForToday(sessions, today).slice(0, 2)) {
        const edit = await propose(session, assessment);
        if (!edit) continue;
        const { decision: _decision, reason, ...proposed } = edit;
        records.push({ date: today, session_id: session.id, level: assessment.level, reasons: assessment.reasons, reason, status: 'proposed', original: sessionEdit(session), proposed });
      }
    }
    return { state: 'notify', note: await compose({ today, sessions, records, snapshot, assessment, dryRun: true }) };
  }

  const outcome = await runMorning({ today, by: 'service', snapshot, sessions, autoApply: morningAutoApply(), propose, apply: applyEdit, save: saveRecord });
  if (outcome.state === 'taken') return { state: 'wait', why: 'The app is running the check right now.' };
  if (outcome.state === 'unknown') return problem('too little sleep and recovery data to judge.', snapshot);
  return { state: 'notify', note: await compose({ today, ...(await todaysRecords()), snapshot, assessment: outcome.assessment }) };
}

const minutesNow = () => { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); };

let running = false;
let lastTried = 0;
let warnedOn = '';
/** Dry runs write nothing to the account, so what they have sent is only remembered here */
let dryRunOn = '';

/** Called every minute; `force` (a manual run) skips the start time and retry spacing, not the once-a-day or 14:00 rules. */
export async function tick(force = false): Promise<void> {
  const today = getLocalDateString();
  const now = minutesNow();
  if (running) return;
  if (now >= config.cutoff && !config.dryRun) {
    if (force) status.lastResult = 'The morning check does not change anything after 14:00.';
    return;
  }
  if (!force) {
    if (now < config.start || now >= config.cutoff) return;
    if (status.notifiedOn === today || dryRunOn === today) return;
    if (Date.now() - lastTried < config.retryMinutes * 60_000) return;
  }
  running = true;
  lastTried = Date.now();
  status.lastAttempt = new Date().toISOString();
  const pastDeadline = now >= config.deadline;
  try {
    const result = await check(today, pastDeadline);
    status.lastError = '';
    if (result.state === 'wait') {
      status.lastResult = result.why;
    } else {
      const failed = result.note.title.includes('check not done');
      // One warning a day; a later success still sends the real notification
      if (!failed || warnedOn !== today || force) await notify(result.note);
      if (failed) warnedOn = today;
      else if (config.dryRun) dryRunOn = today;
      else {
        status.notifiedOn = today;
        await dataService.putAthleteState(`service_notified:${today}`, { at: new Date().toISOString(), title: result.note.title });
      }
      status.lastResult = `Sent: ${result.note.title}`;
      console.log(result.note.message);
    }
    console.log(new Date().toISOString(), status.lastResult);
  } catch (err) {
    status.lastError = err instanceof Error ? err.message : String(err);
    status.lastResult = 'Failed.';
    console.error(new Date().toISOString(), 'Morning check failed:', status.lastError);
    if (pastDeadline && warnedOn !== today) {
      await notify({ title: 'Training: check not done', message: `${status.lastError} The plan is unchanged.` })
        .then(() => { warnedOn = today; })
        .catch((e) => console.error('Could not notify:', e.message));
    }
  } finally {
    running = false;
  }
}
