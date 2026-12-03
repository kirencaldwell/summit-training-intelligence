import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { CalendarDays, CheckCircle2, Loader2, MessageSquareText, Send, Sunrise, X, XCircle } from 'lucide-react';
import type { Goal, PMCDayPoint, TrainingSession } from '../types';
import { KIND_LABEL, listRequests, queueRequest, type CoachRequest, type RequestKind } from '../lib/coachRequests';
import { addDaysToDateOnly, getCurrentTrainingWeekStartDate, getLocalDateString, getNextTrainingWeekStartDate } from '../lib/trainingSessions';
import { buildWeekBudget, defaultCheckIn, readDayNote, type CheckIn, type Feel } from '../lib/weekBudget';

const PREFS_KEY = 'summit_checkin_prefs';
type Prefs = Record<string, { available: boolean; max_minutes: number }>;
const readPrefs = (): Prefs => { try { return JSON.parse(localStorage.getItem(PREFS_KEY) || '{}'); } catch { return {}; } };
const writePrefs = (c: CheckIn) => {
  try {
    const prefs: Prefs = {};
    for (const d of c.days) prefs[String(new Date(`${d.date}T12:00:00`).getDay())] = { available: d.available, max_minutes: d.max_minutes };
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch { /* the pattern just is not remembered */ }
};
const startingCheckIn = (weekStart: string, today: string): CheckIn => {
  const base = defaultCheckIn(weekStart, today);
  const prefs = readPrefs();
  return {
    ...base,
    days: base.days.map((d) => {
      const p = prefs[String(new Date(`${d.date}T12:00:00`).getDay())];
      return p ? { ...d, available: d.date >= today && p.available, max_minutes: p.max_minutes } : { ...d, available: d.date >= today && d.available };
    }),
  };
};
const HOUR_OPTIONS = Array.from({ length: 16 }, (_, i) => (i + 1) * 30);
const dayName = (date: string, opts: Intl.DateTimeFormatOptions) => new Date(`${date}T12:00:00`).toLocaleDateString([], opts);
const when = (iso: string) => new Date(iso).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });

interface Props {
  pmc: PMCDayPoint[];
  goals: Goal[];
  sessions: TrainingSession[];
  /** Called when a request finishes, so the plan shown in the app is reloaded */
  onChanged: () => void;
}

/** Ask the coach: queue a request for the home service, which answers it with Claude Code and the Summit tools. */
export const CoachRequests: React.FC<Props> = ({ pmc, goals, sessions, onChanged }) => {
  const [requests, setRequests] = useState<CoachRequest[]>([]);
  const [planning, setPlanning] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const active = requests.some((r) => r.status === 'queued' || r.status === 'running');

  const refresh = useCallback(async () => {
    try {
      const next = await listRequests();
      setRequests((prev) => {
        const wasActive = new Set(prev.filter((r) => r.status === 'queued' || r.status === 'running').map((r) => r.id));
        if (next.some((r) => wasActive.has(r.id) && r.status === 'done')) onChanged();
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Requests could not be loaded.');
    }
  }, [onChanged]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), active ? 5_000 : 30_000);
    return () => clearInterval(timer);
  }, [refresh, active]);

  const send = async (kind: RequestKind, payload?: CoachRequest['payload']) => {
    setBusy(true);
    setError('');
    try {
      await queueRequest(kind, payload);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The request could not be sent.');
    } finally {
      setBusy(false);
    }
  };

  const recent = requests.slice(0, 4);
  return (
    <section className="glass-panel rounded-2xl border border-white/10 p-4 space-y-3" aria-label="Ask the coach">
      <div className="flex items-center gap-2">
        <MessageSquareText className="w-4 h-4 text-cyan-400" />
        <h2 className="text-sm font-bold text-white">Ask the coach</h2>
        <span className="text-[11px] text-slate-500">answers in about a minute</span>
      </div>
      <div className="flex flex-wrap gap-2">
        <button onClick={() => setPlanning(true)} disabled={busy} className="min-h-10 px-3 rounded-lg bg-cyan-500 text-xs font-bold text-slate-950 hover:bg-cyan-400 disabled:opacity-50 inline-flex items-center gap-2"><CalendarDays className="w-3.5 h-3.5" /> Plan a week</button>
        <button onClick={() => void send('adjust_today')} disabled={busy} className="min-h-10 px-3 rounded-lg border border-white/10 text-xs font-semibold text-slate-200 hover:bg-white/5 disabled:opacity-50 inline-flex items-center gap-2"><Sunrise className="w-3.5 h-3.5" /> Adjust today</button>
        <button onClick={() => void send('review_week')} disabled={busy} className="min-h-10 px-3 rounded-lg border border-white/10 text-xs font-semibold text-slate-200 hover:bg-white/5 disabled:opacity-50 inline-flex items-center gap-2"><Send className="w-3.5 h-3.5" /> Review last week</button>
      </div>
      {error && <p role="alert" className="text-xs text-rose-300">{error}</p>}
      {recent.length > 0 && (
        <ul className="space-y-2">
          {recent.map((r) => (
            <li key={r.id} className="rounded-lg border border-white/10 bg-slate-900/50 p-3 text-xs">
              <p className="flex items-center gap-2 font-semibold text-slate-200">
                {r.status === 'done' ? <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" /> : r.status === 'failed' ? <XCircle className="w-3.5 h-3.5 text-rose-400" /> : <Loader2 className="w-3.5 h-3.5 text-cyan-400 animate-spin" />}
                {KIND_LABEL[r.kind]}{r.source === 'schedule' ? ' (Sunday)' : ''}
                <span className="font-normal text-slate-500">{when(r.created_at)} · {r.status === 'queued' ? 'waiting' : r.status === 'running' ? 'working…' : r.status}</span>
              </p>
              {r.result && <p className="mt-2 whitespace-pre-wrap text-slate-300">{r.result}</p>}
              {r.error && <p className="mt-2 text-rose-300">{r.error}</p>}
            </li>
          ))}
        </ul>
      )}
      {planning && <PlanWeekForm pmc={pmc} goals={goals} sessions={sessions} onClose={() => setPlanning(false)} onSend={async (c) => { writePrefs(c); await send('plan_week', { check_in: c }); setPlanning(false); }} />}
    </section>
  );
};

const PlanWeekForm: React.FC<Pick<Props, 'pmc' | 'goals' | 'sessions'> & { onClose: () => void; onSend: (c: CheckIn) => Promise<void> }> = ({ pmc, goals, sessions, onClose, onSend }) => {
  const today = getLocalDateString();
  const dow = new Date().getDay();
  const thisWeek = getCurrentTrainingWeekStartDate();
  const nextWeek = getNextTrainingWeekStartDate();
  const [checkIn, setCheckIn] = useState<CheckIn>(() => startingCheckIn(dow === 0 || dow >= 5 ? nextWeek : thisWeek, today));
  const [sending, setSending] = useState(false);
  const budget = useMemo(() => buildWeekBudget({ checkIn, pmc, goals, sessions, today }), [checkIn, pmc, goals, sessions, today]);
  const anyAvailable = checkIn.days.some((d) => d.available);
  const setDay = (date: string, patch: Partial<CheckIn['days'][number]>) => setCheckIn((c) => ({ ...c, days: c.days.map((d) => (d.date === date ? { ...d, ...patch } : d)) }));
  const weekLabel = `${dayName(checkIn.week_start, { month: 'short', day: 'numeric' })} – ${dayName(addDaysToDateOnly(checkIn.week_start, 6), { month: 'short', day: 'numeric' })}`;

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4 bg-black/80 backdrop-blur-md" role="dialog" aria-modal="true" aria-label="Plan a week">
      <div className="w-full sm:max-w-2xl glass-panel rounded-t-2xl sm:rounded-2xl border border-white/15 p-4 sm:p-5 shadow-2xl space-y-4 max-h-[94dvh] overflow-y-auto">
        <div className="flex items-start justify-between gap-3">
          <h2 className="text-lg font-bold text-white flex items-center gap-2"><CalendarDays className="w-4 h-4 text-cyan-400" /> Plan the week · {weekLabel}</h2>
          <button onClick={onClose} aria-label="Close" className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-slate-400 hover:text-white"><X className="w-5 h-5" /></button>
        </div>
        <div className="flex gap-2">
          {[{ id: thisWeek, label: 'This week (from today)' }, { id: nextWeek, label: 'Next week' }].map((w) => (
            <button key={w.id} type="button" onClick={() => setCheckIn(startingCheckIn(w.id, today))} aria-pressed={checkIn.week_start === w.id}
              className={`min-h-10 flex-1 rounded-lg border px-3 text-xs font-semibold ${checkIn.week_start === w.id ? 'border-cyan-500/50 bg-cyan-500/15 text-cyan-200' : 'border-white/10 text-slate-300 hover:bg-white/5'}`}>{w.label}</button>
          ))}
        </div>
        <div>
          <p className="text-sm font-semibold text-slate-200">Which days can you train, and for how long at most?</p>
          <p className="text-[11px] text-slate-500">Or type each day in your own words: "90 min" sets the limit, "off" turns the day off, the rest goes to the coach.</p>
          <ul className="mt-2 space-y-1.5">
            {checkIn.days.map((d) => {
              const past = d.date < today;
              return (
                <li key={d.date} className={`flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-white/10 bg-slate-900/50 px-3 py-1.5 ${past ? 'opacity-40' : ''}`}>
                  <label className="flex min-h-10 flex-1 items-center gap-2.5 text-sm text-slate-200">
                    <input type="checkbox" checked={d.available} disabled={past} onChange={(e) => setDay(d.date, { available: e.target.checked })} className="accent-cyan-500 w-4 h-4" />
                    <span className="w-24 font-semibold">{dayName(d.date, { weekday: 'long' })}</span>
                    <span className="text-xs text-slate-500">{dayName(d.date, { month: 'short', day: 'numeric' })}</span>
                  </label>
                  <select value={d.max_minutes} disabled={past || !d.available} onChange={(e) => setDay(d.date, { max_minutes: Number(e.target.value) })} aria-label={`Longest session on ${dayName(d.date, { weekday: 'long' })}`}
                    className="min-h-10 rounded-lg bg-slate-900 border border-white/10 px-2 text-sm text-white disabled:opacity-40">
                    {HOUR_OPTIONS.map((m) => <option key={m} value={m}>{m / 60} h</option>)}
                  </select>
                  {!past && (
                    <input type="text" value={d.note ?? ''} maxLength={160} onChange={(e) => setDay(d.date, { note: e.target.value, ...readDayNote(e.target.value) })} aria-label={`Note for ${dayName(d.date, { weekday: 'long' })}`}
                      placeholder="Just type it: 1 hour, commute there and back · e-bike only · off"
                      className="basis-full min-h-9 rounded-lg bg-slate-900/90 border border-white/10 px-3 text-base sm:text-xs text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500/50" />
                  )}
                </li>
              );
            })}
          </ul>
        </div>
        <div>
          <p className="text-sm font-semibold text-slate-200">How do you feel?</p>
          <div className="mt-2 flex gap-2">
            {([['fresh', 'Fresh'], ['normal', 'Normal'], ['tired', 'Tired']] as [Feel, string][]).map(([id, label]) => (
              <button key={id} type="button" onClick={() => setCheckIn((c) => ({ ...c, feel: id }))} aria-pressed={checkIn.feel === id}
                className={`min-h-10 flex-1 rounded-lg border px-3 text-xs font-semibold ${checkIn.feel === id ? 'border-cyan-500/50 bg-cyan-500/15 text-cyan-200' : 'border-white/10 text-slate-300 hover:bg-white/5'}`}>{label}</button>
            ))}
          </div>
        </div>
        <div>
          <label htmlFor="plan-notes" className="text-sm font-semibold text-slate-200">Anything the coach should know?</label>
          <textarea id="plan-notes" value={checkIn.notes} onChange={(e) => setCheckIn((c) => ({ ...c, notes: e.target.value }))} rows={2} placeholder="Travelling Thursday, want one big hike on Saturday…"
            className="mt-2 w-full rounded-lg bg-slate-900/90 border border-white/10 px-3 py-2 text-base sm:text-sm text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500/50" />
        </div>
        <div className="rounded-lg border border-cyan-500/20 bg-cyan-500/5 p-3 space-y-1" aria-label="Load budget">
          <p className="text-sm font-bold text-cyan-200">{anyAvailable ? `The week should hold about ${budget.week_tss_target} TSS` : 'Pick at least one day'}</p>
          <ul className="space-y-1 text-[11px] text-slate-300 list-disc pl-4">{budget.reasons.map((r, i) => <li key={i}>{r}</li>)}</ul>
        </div>
        <p className="text-[11px] text-amber-300">Open sessions on the days you offer will be replaced by the new plan.</p>
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="min-h-10 px-3 text-xs font-semibold text-slate-400 hover:text-white">Cancel</button>
          <button disabled={!anyAvailable || sending} onClick={() => { setSending(true); void onSend(checkIn).finally(() => setSending(false)); }}
            className="min-h-10 px-4 rounded-lg bg-cyan-500 text-xs font-bold text-slate-950 hover:bg-cyan-400 disabled:opacity-50 inline-flex items-center gap-2"><Send className="w-3.5 h-3.5" /> Send to coach</button>
        </div>
      </div>
    </div>
  );
};
