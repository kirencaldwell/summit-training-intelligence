import type { MorningRecord, ReadinessAssessment } from '../src/lib/morningCheck';
import { readinessLine, type ReadinessSnapshot } from '../src/lib/readiness';
import type { TrainingSession } from '../src/types';

export interface Note { title: string; message: string }

const size = (s: { duration_minutes: number; target_tss?: number }) =>
  `${s.duration_minutes} min${s.target_tss !== undefined && s.target_tss !== null ? `, TSS ${s.target_tss}` : ''}`;

const LEVEL = { good: 'Recovered', low: 'Not fully recovered', poor: 'Poorly recovered', unknown: 'Recovery unknown' };

/** The morning notification, written by software; the only coach words in it are the reason for a change. */
export function morningNote(input: {
  today: string;
  sessions: TrainingSession[];
  records: MorningRecord[];
  snapshot?: ReadinessSnapshot;
  assessment?: ReadinessAssessment;
  /** Why the check did not happen, when it did not */
  problem?: string;
  dryRun?: boolean;
}): Note {
  const { sessions, records, snapshot, assessment, problem } = input;
  const todays = sessions.filter((s) => s.session_date === input.today && (s.status === 'ACCEPTED' || s.status === 'COMPLETED'));
  const lines: string[] = [];
  for (const s of todays) {
    const r = records.find((x) => x.session_id === s.id);
    if (r?.status === 'applied') lines.push(`Eased: ${r.proposed.title} (${size(r.proposed)}), was ${size(r.original)}. ${r.reason}`);
    else if (r?.status === 'proposed') lines.push(`${s.title} (${size(s)}). Suggested instead: ${r.proposed.title} (${size(r.proposed)}). ${r.reason} Open the app to apply it.`);
    else lines.push(`${s.title} (${size(s)})${s.status === 'COMPLETED' ? ', done' : ''}`);
  }
  if (todays.length === 0) lines.push('Nothing planned today.');
  const level = assessment?.level ?? records[0]?.level;
  const figures = snapshot ? readinessLine(snapshot.facts) : '';
  if (problem) lines.push(`Recovery check not done: ${problem} The plan is unchanged.`);
  else if (level) {
    const why = assessment?.reasons.length ? ` (${assessment.reasons.join('; ')})` : '';
    lines.push(`${LEVEL[level]}${why}.${figures ? ` ${figures.charAt(0).toUpperCase()}${figures.slice(1)}.` : ''}`);
  }
  const changed = records.some((r) => r.status === 'applied');
  const suggested = records.some((r) => r.status === 'proposed');
  const title = problem ? 'Training: check not done' : changed ? 'Training: today was eased' : suggested ? 'Training: easier session suggested' : 'Training today';
  return { title: input.dryRun ? `[Dry run] ${title}` : title, message: lines.join('\n') };
}
