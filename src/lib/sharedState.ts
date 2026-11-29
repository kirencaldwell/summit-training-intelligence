import {
  markMorningChecked, morningAutoApply, readRecords, setMorningAutoApply, writeRecord, type MorningRecord,
} from './morningCheck';
import { readSnapshots, saveSnapshot, type ReadinessSnapshot } from './readiness';
import { dataService } from './supabase';

/**
 * The morning check's state, kept in step between this device and the account (athlete_state), so the app and the home
 * service see the same readings, changes and once-a-day marker. localStorage stays the working copy; without the table
 * (local mode, or the SQL not run yet) each device simply keeps its own, as before.
 */
const RUN = (date: string) => `morning_run:${date}`;
const AUTO = 'morning_auto';
/** A run that has not finished after this long is taken to have died */
const STALE_RUN_MS = 10 * 60 * 1000;

export interface MorningRun {
  status: 'running' | 'done';
  by: string;
  at: string;
}

/** Brings this device in line with the account. */
export async function syncMorningState(today: string): Promise<void> {
  const rows = await dataService.getAthleteState();
  if (!rows) return;
  const snapshots = readSnapshots();
  const records = readRecords();
  let sawAuto = false;
  for (const { key, value } of rows) {
    if (!value || typeof value !== 'object') continue;
    if (key.startsWith('readiness:')) {
      const s = value as ReadinessSnapshot;
      if (!snapshots[s.date] || s.fetched_at > snapshots[s.date].fetched_at) saveSnapshot(s);
    } else if (key.startsWith('morning_record:')) {
      const r = value as MorningRecord;
      const mine = records[r.session_id];
      if (!mine || (r.updated_at ?? '') >= (mine.updated_at ?? '')) writeRecord(r);
    } else if (key === AUTO) {
      sawAuto = true;
      setMorningAutoApply((value as { on?: boolean }).on !== false);
    } else if (key === RUN(today) && (value as MorningRun).status === 'done') {
      markMorningChecked(today);
    }
  }
  // A device that had turned auto-apply off before settings were shared keeps that choice
  if (!sawAuto && !morningAutoApply()) await dataService.createAthleteState(AUTO, { on: false });
}

/** Saves a record here and on the account. Returns false when it could only be kept on this device. */
export async function shareRecord(record: MorningRecord): Promise<boolean> {
  const stamped = { ...record, updated_at: new Date().toISOString() };
  writeRecord(stamped);
  return dataService.putAthleteState(`morning_record:${record.session_id}`, stamped);
}

export async function shareAutoApply(on: boolean): Promise<void> {
  setMorningAutoApply(on);
  await dataService.putAthleteState(AUTO, { on });
}

/**
 * Takes today's run so that only one device does it. 'unavailable' means there is no shared marker, and the device's
 * own one is all there is.
 */
export async function claimMorningRun(today: string, by: string): Promise<'claimed' | 'taken' | 'unavailable'> {
  const run: MorningRun = { status: 'running', by, at: new Date().toISOString() };
  const first = await dataService.createAthleteState(RUN(today), run);
  if (first !== 'exists') return first === 'created' ? 'claimed' : 'unavailable';
  const current = (await dataService.getAthleteState())?.find((r) => r.key === RUN(today))?.value as MorningRun | undefined;
  if (current?.status !== 'running' || Date.now() - Date.parse(current.at) < STALE_RUN_MS) return 'taken';
  await dataService.deleteAthleteState(RUN(today));
  return (await dataService.createAthleteState(RUN(today), run)) === 'created' ? 'claimed' : 'taken';
}

export async function finishMorningRun(today: string, by: string): Promise<void> {
  markMorningChecked(today);
  await dataService.putAthleteState(RUN(today), { status: 'done', by, at: new Date().toISOString() } satisfies MorningRun);
}

/** Gives the day back after a run that could not finish, so it can be tried again. */
export async function releaseMorningRun(today: string): Promise<void> {
  await dataService.deleteAthleteState(RUN(today));
}
