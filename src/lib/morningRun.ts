import {
  assessReadiness, recordFor, sessionEdit, sessionsForToday,
  type MorningRecord, type ProposedEdit, type ReadinessAssessment, type SessionEdit,
} from './morningCheck';
import { hasLastNight, readSnapshots, type ReadinessSnapshot } from './readiness';
import { claimMorningRun, finishMorningRun, releaseMorningRun } from './sharedState';
import type { TrainingSession } from '../types';

/**
 * One morning check, as run by the app and by the home service: judge recovery in software, and only when it is low or
 * poor ask the coach for an easier version of today's accepted sessions.
 */
export interface MorningDeps {
  today: string;
  /** Who is running it, kept with the marker */
  by: string;
  snapshot: ReadinessSnapshot;
  sessions: TrainingSession[];
  autoApply: boolean;
  propose: (session: TrainingSession, assessment: ReadinessAssessment) => Promise<ProposedEdit | null>;
  apply: (session: TrainingSession, edit: SessionEdit) => Promise<void>;
  /** Keeps a record (with the original session, so a change can be undone) */
  save: (record: MorningRecord) => Promise<void>;
}

export type MorningOutcome =
  /** Another device has run it, or is running it now */
  | { state: 'taken' }
  /** Too little data to judge: the day is left open for a later try */
  | { state: 'unknown'; assessment: ReadinessAssessment }
  | { state: 'done'; assessment: ReadinessAssessment; records: MorningRecord[] };

export async function runMorning(deps: MorningDeps): Promise<MorningOutcome> {
  const { today, snapshot } = deps;
  const assessment = assessReadiness(snapshot.facts, Object.values(readSnapshots()), today);
  // Recovery and resting heart rate alone can arrive before the watch has synced the night
  if (assessment.level === 'unknown' || !hasLastNight(snapshot.facts)) return { state: 'unknown', assessment };
  if ((await claimMorningRun(today, deps.by)) === 'taken') return { state: 'taken' };
  const records: MorningRecord[] = [];
  try {
    const todays = sessionsForToday(deps.sessions, today).filter((s) => !recordFor(s.id, today));
    if (assessment.level === 'low' || assessment.level === 'poor') {
      for (const session of todays.slice(0, 2)) {
        const edit = await deps.propose(session, assessment);
        const base = { date: today, session_id: session.id, level: assessment.level, reasons: assessment.reasons, original: sessionEdit(session) };
        let record: MorningRecord;
        if (!edit) {
          record = { ...base, reason: 'The coach kept today\'s session as planned.', status: 'kept', proposed: sessionEdit(session) };
          await deps.save(record);
        } else {
          const { decision: _decision, reason, ...proposed } = edit;
          record = { ...base, reason, status: 'proposed', proposed };
          // Saved before the plan changes, so the original can never be lost
          await deps.save(record);
          if (deps.autoApply) {
            await deps.apply(session, proposed);
            record = { ...record, status: 'applied' };
            await deps.save(record);
          }
        }
        records.push(record);
      }
    }
  } catch (err) {
    await releaseMorningRun(today).catch(() => {});
    throw err;
  }
  await finishMorningRun(today, deps.by);
  return { state: 'done', assessment, records };
}
