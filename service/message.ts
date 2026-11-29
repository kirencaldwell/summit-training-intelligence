import type { DailyMessage } from '../src/lib/dailyMessage';
import type { MorningRecord, ReadinessAssessment } from '../src/lib/morningCheck';
import { readinessLine, type ReadinessSnapshot } from '../src/lib/readiness';
import type { TrainingSession } from '../src/types';

export interface Note { title: string; message: string }

const size = (s: { duration_minutes: number; target_tss?: number }) =>
  `${s.duration_minutes} min${s.target_tss !== undefined && s.target_tss !== null ? `, TSS ${s.target_tss}` : ''}`;

/** The start of a session's description, cut at a word. */
const gist = (text: string | undefined, max = 220) => {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, flat.lastIndexOf(' ', max))}…`;
};

const LEVEL = { good: 'Recovered', low: 'Not fully recovered', poor: 'Poorly recovered', unknown: 'Recovery unknown' };

/** The morning notification: laid out by software; the coach's words are the reason for a change and the points to consider. */
export function morningNote(input: {
  today: string;
  sessions: TrainingSession[];
  records: MorningRecord[];
  snapshot?: ReadinessSnapshot;
  assessment?: ReadinessAssessment;
  /** Why the check did not happen, when it did not */
  problem?: string;
  considerations?: string[];
  dryRun?: boolean;
}): Note & { daily: DailyMessage } {
  const { sessions, records, snapshot, assessment, problem } = input;
  const todays = sessions.filter((s) => s.session_date === input.today && (s.status === 'ACCEPTED' || s.status === 'COMPLETED'));
  const lines: string[] = [];
  for (const s of todays) {
    const r = records.find((x) => x.session_id === s.id);
    if (r?.status === 'applied') lines.push(`${r.proposed.title} (${size(r.proposed)})`, gist(r.proposed.details), `CHANGED from ${r.original.title} (${size(r.original)}): ${r.reason}`);
    else if (r?.status === 'proposed') lines.push(`${s.title} (${size(s)})`, gist(s.details), `SUGGESTED instead: ${r.proposed.title} (${size(r.proposed)}). ${r.reason} Open the app to apply it.`);
    else lines.push(`${s.title} (${size(s)})${s.status === 'COMPLETED' ? ', done' : ''}`, ...(s.status === 'COMPLETED' ? [] : [gist(s.details)]));
    lines.push('');
  }
  if (todays.length === 0) lines.push('Nothing planned today.', '');
  const level = assessment?.level ?? records[0]?.level;
  const figures = snapshot ? readinessLine(snapshot.facts) : '';
  if (problem) lines.push(`Recovery check not done: ${problem} The plan is unchanged.`);
  else if (level) {
    const why = assessment?.reasons.length ? ` (${assessment.reasons.join('; ')})` : '';
    lines.push(`${LEVEL[level]}${why}.${figures ? ` ${figures.charAt(0).toUpperCase()}${figures.slice(1)}.` : ''}`);
  }
  if (input.considerations?.length) lines.push('', 'Consider:', ...input.considerations.map((c) => `• ${c}`));
  const changed = records.some((r) => r.status === 'applied');
  const suggested = records.some((r) => r.status === 'proposed');
  const title = problem ? 'Training: check not done' : changed ? 'Training: today was eased' : suggested ? 'Training: easier session suggested' : 'Training today';
  const heading = input.dryRun ? `[Dry run] ${title}` : title;
  const daily: DailyMessage = {
    date: input.today,
    sent_at: new Date().toISOString(),
    title: heading,
    sessions: todays.map((s) => {
      const r = records.find((x) => x.session_id === s.id);
      return {
        id: s.id, title: s.title, sport_type: s.sport_type, duration_minutes: s.duration_minutes, target_tss: s.target_tss,
        focus: s.focus, details: s.details, done: s.status === 'COMPLETED',
        change: r && (r.status === 'applied' || r.status === 'proposed') ? { status: r.status, reason: r.reason, original: r.original, proposed: r.proposed } : undefined,
      };
    }),
    recovery: snapshot && level ? { level, reasons: assessment?.reasons ?? records[0]?.reasons ?? [], figures: snapshot.facts } : undefined,
    problem,
    considerations: input.considerations ?? [],
  };
  return { daily, title: heading, message: lines.filter((l, i) => l !== '' || lines[i - 1] !== '').join('\n').trim() };
}
