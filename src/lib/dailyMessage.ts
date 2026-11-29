import type { MorningRecord, ReadinessLevel } from './morningCheck';
import type { ReadinessFacts } from './readiness';
import { dataService } from './supabase';

/**
 * The morning message the home service sends: the notification's content, kept on the account (athlete_state) so the
 * app can show it laid out in full.
 */
export interface DailySession {
  id: string;
  title: string;
  sport_type: string;
  duration_minutes: number;
  target_tss?: number;
  focus: string;
  details: string;
  done: boolean;
  /** What this morning's check changed or suggested; the session fields above are then the new version if applied */
  change?: Pick<MorningRecord, 'status' | 'reason' | 'original' | 'proposed'>;
}

export interface DailyMessage {
  date: string;
  sent_at: string;
  title: string;
  sessions: DailySession[];
  recovery?: { level: ReadinessLevel; reasons: string[]; figures: ReadinessFacts };
  /** Why the recovery check did not happen */
  problem?: string;
  considerations: string[];
}

const PREFIX = 'daily_message:';

export const saveDailyMessage = (message: DailyMessage) => dataService.putAthleteState(`${PREFIX}${message.date}`, message);

/** The last two weeks of messages, newest first. Empty where there is nowhere shared to keep them. */
export async function loadDailyMessages(): Promise<DailyMessage[]> {
  const rows = (await dataService.getAthleteState(14)) ?? [];
  return rows
    .filter((r) => r.key.startsWith(PREFIX))
    .map((r) => r.value as DailyMessage)
    .filter((m) => m && typeof m.date === 'string' && Array.isArray(m.sessions) && Array.isArray(m.considerations))
    .sort((a, b) => b.date.localeCompare(a.date));
}
