import React, { useCallback, useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, HeartPulse, Lightbulb, Loader2 } from 'lucide-react';
import { loadDailyMessages, type DailyMessage, type DailySession } from '../lib/dailyMessage';
import type { MorningRecord } from '../lib/morningCheck';
import { getLocalDateString } from '../lib/trainingSessions';

interface DailyMessageViewProps {
  /** The morning changes as they stand now, which may be newer than the message */
  records: MorningRecord[];
  onDecision: (record: MorningRecord, action: 'apply' | 'keep' | 'undo') => void;
  onOpenWeek: () => void;
}

const LEVEL = {
  good: { label: 'Recovered', box: 'border-emerald-500/30 bg-emerald-500/10', text: 'text-emerald-300' },
  low: { label: 'Not fully recovered', box: 'border-amber-500/30 bg-amber-500/10', text: 'text-amber-300' },
  poor: { label: 'Poorly recovered', box: 'border-rose-500/30 bg-rose-500/10', text: 'text-rose-300' },
  unknown: { label: 'Recovery unknown', box: 'border-white/10 bg-slate-900/50', text: 'text-slate-300' },
};

const size = (s: { duration_minutes: number; target_tss?: number }) =>
  `${s.duration_minutes} min${s.target_tss != null ? ` · ${s.target_tss} TSS` : ''}`;

const longDate = (date: string) => new Date(`${date}T12:00:00`).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });

/** The morning message from the home service, laid out in full. Opening the notification lands here. */
export const DailyMessageView: React.FC<DailyMessageViewProps> = ({ records, onDecision, onOpenWeek }) => {
  const [messages, setMessages] = useState<DailyMessage[] | null>(null);
  const [index, setIndex] = useState(0);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    loadDailyMessages()
      .then((list) => { setMessages(list); setError(''); })
      .catch((err) => { setMessages((m) => m ?? []); setError(err instanceof Error ? err.message : 'Could not load the message.'); });
  }, []);
  useEffect(() => {
    load();
    const refresh = () => { if (document.visibilityState === 'visible') { setIndex(0); load(); } };
    document.addEventListener('visibilitychange', refresh);
    return () => document.removeEventListener('visibilitychange', refresh);
  }, [load]);

  if (!messages) {
    return <p className="flex items-center justify-center gap-2 py-16 text-sm text-slate-400"><Loader2 className="w-4 h-4 animate-spin" /> Loading this morning's message…</p>;
  }
  const message = messages[Math.min(index, messages.length - 1)];
  if (!message) {
    return (
      <div className="mx-auto max-w-2xl rounded-2xl border border-white/10 bg-slate-900/60 p-6 text-center space-y-2">
        <p className="text-sm font-semibold text-white">No morning message yet</p>
        <p className="text-xs text-slate-400">The home service writes one each morning once your sleep has synced.</p>
        {error && <p role="alert" className="text-xs text-rose-300">{error}</p>}
      </div>
    );
  }

  const today = getLocalDateString();
  const recovery = message.recovery;
  const level = LEVEL[recovery?.level ?? 'unknown'];
  const figures: [string, string][] = recovery ? ([
    ['Sleep', recovery.figures.sleep_hours !== undefined ? `${recovery.figures.sleep_hours} h` : ''],
    ['Sleep score', recovery.figures.sleep_score !== undefined ? `${recovery.figures.sleep_score}` : ''],
    ['HRV', recovery.figures.hrv_ms !== undefined ? `${recovery.figures.hrv_ms} ms` : ''],
    ['Resting HR', recovery.figures.resting_hr !== undefined ? `${recovery.figures.resting_hr}` : ''],
    ['Recovery', recovery.figures.recovery_pct !== undefined ? `${recovery.figures.recovery_pct}%` : ''],
  ] as [string, string][]).filter(([, v]) => v) : [];

  const change = (s: DailySession) => {
    if (!s.change) return null;
    // The record as it stands now: it may have been restored or applied since the message was sent
    const live = records.find((r) => r.session_id === s.id && r.date === message.date);
    const status = live?.status ?? s.change.status;
    const heading = { applied: 'Eased this morning', proposed: 'Suggested change', undone: 'Original restored', kept: 'Kept as planned' }[status];
    return (
      <div className="rounded-xl border border-cyan-500/30 bg-cyan-500/10 p-3 space-y-2">
        <p className="text-[11px] font-semibold uppercase text-cyan-300">{heading}</p>
        <p className="text-sm text-slate-200">
          <span className="text-slate-400">{s.change.original.title}, {size(s.change.original)}</span>
          {' → '}
          <span className="font-semibold text-white">{s.change.proposed.title}, {size(s.change.proposed)}</span>
        </p>
        <p className="text-sm text-slate-300">{s.change.reason}</p>
        {status === 'proposed' && <p className="whitespace-pre-line text-xs text-slate-400">{s.change.proposed.details}</p>}
        {live && message.date === today && (status === 'applied' || status === 'proposed') && (
          <div className="flex flex-wrap gap-2">
            {status === 'proposed' ? (
              <>
                <button type="button" onClick={() => onDecision(live, 'apply')} className="min-h-11 rounded-lg bg-cyan-500 px-4 text-sm font-bold text-slate-950 hover:bg-cyan-400">Make it easier</button>
                <button type="button" onClick={() => onDecision(live, 'keep')} className="min-h-11 rounded-lg border border-white/15 px-4 text-sm font-semibold text-slate-200 hover:bg-white/10">Keep as planned</button>
              </>
            ) : (
              <button type="button" onClick={() => onDecision(live, 'undo')} className="min-h-11 rounded-lg border border-white/15 px-4 text-sm font-semibold text-slate-200 hover:bg-white/10">Restore the original</button>
            )}
          </div>
        )}
      </div>
    );
  };

  const shown = (s: DailySession) => {
    const status = records.find((r) => r.session_id === s.id && r.date === message.date)?.status ?? s.change?.status;
    if (!s.change) return s;
    return { ...s, ...(status === 'applied' ? s.change.proposed : s.change.original) };
  };

  return (
    <article className="mx-auto max-w-2xl space-y-4">
      <header className="flex items-center justify-between gap-2">
        <button type="button" aria-label="Earlier day" disabled={index >= messages.length - 1} onClick={() => setIndex((i) => i + 1)} className="min-h-11 min-w-11 grid place-items-center rounded-lg border border-white/10 text-slate-300 disabled:opacity-30"><ChevronLeft className="w-4 h-4" /></button>
        <div className="text-center">
          <p className="text-[11px] font-semibold uppercase text-cyan-300">{message.date === today ? 'Today' : 'Earlier'}</p>
          <h1 className="text-lg font-bold text-white">{longDate(message.date)}</h1>
          <p className="text-[11px] text-slate-500">Sent {new Date(message.sent_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</p>
        </div>
        <button type="button" aria-label="Later day" disabled={index === 0} onClick={() => setIndex((i) => i - 1)} className="min-h-11 min-w-11 grid place-items-center rounded-lg border border-white/10 text-slate-300 disabled:opacity-30"><ChevronRight className="w-4 h-4" /></button>
      </header>

      {message.sessions.length === 0 && <p className="rounded-2xl border border-white/10 bg-slate-900/60 p-4 text-sm text-slate-200">Nothing planned: a rest day.</p>}
      {message.sessions.map((s) => {
        const now = shown(s);
        return (
          <section key={s.id} className="rounded-2xl border border-white/10 bg-slate-900/60 p-4 space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-bold text-white">{now.title}</h2>
                <p className="text-xs text-slate-400">{size(now)}{now.focus ? ` · ${now.focus}` : ''}</p>
              </div>
              {s.done && <span className="shrink-0 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold text-emerald-300">Done</span>}
            </div>
            {now.details && <p className="whitespace-pre-line text-sm leading-relaxed text-slate-300">{now.details}</p>}
            {change(s)}
          </section>
        );
      })}

      <section className={`rounded-2xl border p-4 space-y-3 ${level.box}`}>
        <h2 className={`flex items-center gap-2 text-sm font-bold ${level.text}`}><HeartPulse className="w-4 h-4" /> {message.problem ? 'Recovery check not done' : level.label}</h2>
        {message.problem && <p className="text-sm text-slate-200">{message.problem} The plan is unchanged.</p>}
        {figures.length > 0 && (
          <dl className="grid grid-cols-3 gap-2 sm:grid-cols-5">
            {figures.map(([name, value]) => (
              <div key={name} className="rounded-lg bg-slate-950/50 p-2">
                <dt className="text-[10px] uppercase text-slate-400">{name}</dt>
                <dd className="text-sm font-semibold text-white">{value}</dd>
              </div>
            ))}
          </dl>
        )}
        {recovery && recovery.reasons.length > 0 && <p className="text-xs text-slate-300">Seen: {recovery.reasons.join('; ')}.</p>}
      </section>

      {message.considerations.length > 0 && (
        <section className="rounded-2xl border border-amber-500/20 bg-slate-900/60 p-4 space-y-2">
          <h2 className="flex items-center gap-2 text-sm font-bold text-amber-200"><Lightbulb className="w-4 h-4" /> To consider</h2>
          <ul className="space-y-2">
            {message.considerations.map((c) => <li key={c} className="flex gap-2 text-sm leading-relaxed text-slate-200"><span className="text-amber-300">•</span><span>{c}</span></li>)}
          </ul>
        </section>
      )}
      {error && <p role="alert" className="text-xs text-rose-300">{error}</p>}
      <button type="button" onClick={onOpenWeek} className="min-h-11 w-full rounded-xl border border-white/10 text-sm font-semibold text-slate-200 hover:bg-white/10">Open this week's training</button>
    </article>
  );
};
