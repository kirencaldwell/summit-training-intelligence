import React, { useMemo } from 'react';
import { AlertTriangle, CheckCircle2, Circle, ListChecks } from 'lucide-react';
import type { Activity, AthleteProfile, Goal, PMCDayPoint, TrainingSession } from '../types';
import { formatMetricValue, metricValueAt, type MetricContext, type TrackingMetric } from '../lib/trackingMetrics';
import { getLocalDateString, getWeekStartDate } from '../lib/trainingSessions';
import type { LoadProfile } from '../lib/trainingMath';
import { buildWeekBudget, defaultCheckIn } from '../lib/weekBudget';

interface Props {
  activities: Activity[];
  pmc: PMCDayPoint[];
  goals: Goal[];
  sessions: TrainingSession[];
  profile: AthleteProfile | null;
  loadProfile?: LoadProfile;
}

const sessionKinds = new Set(['weekly_sessions', 'weekly_volume', 'days_since_flare']);
const dayLabel = (date: string) => new Date(`${date}T12:00:00`).toLocaleDateString([], { weekday: 'short' });

/**
 * This week against the plan: the load so far versus the budget, and each goal's weekly contract as a checklist
 * (what is done, what is still planned and for which day, what has no session planned yet). All of it is measured from
 * the activities; nothing here is a model's opinion.
 */
export const ThisWeekPanel: React.FC<Props> = ({ activities, pmc, goals, sessions, profile, loadProfile }) => {
  const today = getLocalDateString();
  const weekStart = getWeekStartDate(today);

  const view = useMemo(() => {
    const active = goals.filter((g) => g.status === 'ACTIVE');
    const budget = buildWeekBudget({ checkIn: defaultCheckIn(weekStart, today), pmc, goals: active, sessions, today });
    const thisWeek = activities.filter((a) => getLocalDateString(new Date(a.start_date)) >= weekStart);
    const ctx: MetricContext = { activities: thisWeek, sessions, pmc, profile, loadProfile, today };
    const planned = sessions.filter((s) => s.week_start_date === weekStart && s.status === 'ACCEPTED' && s.session_date >= today);
    const contract = active.flatMap((g) => (g.tracking_metrics ?? []).filter((m) => sessionKinds.has(m.kind)).map((m) => {
      // days_since_flare needs the whole history, not just this week
      const value = m.kind === 'days_since_flare' ? metricValueAt(m, today, { ...ctx, activities }) : metricValueAt(m, today, ctx);
      const label = `${g.name}: ${m.name}`.toLowerCase();
      const serving = planned.filter((s) => (s.purpose ?? '').toLowerCase() === label);
      return { goal: g.name, metric: m, value: value ?? 0, serving };
    }));
    return { budget, contract };
  }, [activities, pmc, goals, sessions, profile, loadProfile, today, weekStart]);

  const { budget, contract } = view;
  if (contract.length === 0 && !budget) return null;
  const over = budget.done_tss + budget.booked_tss > budget.week_tss_max;
  const bar = (v: number, max: number) => `${Math.max(0, Math.min(100, (v / Math.max(max, 1)) * 100))}%`;

  return (
    <section className="glass-panel rounded-2xl border border-white/10 p-4 space-y-3" aria-label="This week">
      <div className="flex items-center gap-2">
        <ListChecks className="w-4 h-4 text-cyan-400" />
        <h2 className="text-sm font-bold text-white">This week</h2>
        <span className="text-[11px] text-slate-500">from {dayLabel(weekStart)} {weekStart.slice(5)}</span>
      </div>

      <div className="space-y-1.5">
        <p className="text-xs text-slate-300">
          <span className="font-semibold text-white">{Math.round(budget.done_tss)} TSS done</span>
          {budget.booked_tss > 0 && <> + {Math.round(budget.booked_tss)} planned</>}
          <span className="text-slate-500"> · budget {budget.week_tss_min}–{budget.week_tss_max} (aim {budget.week_tss_target})</span>
        </p>
        <div className="relative h-2 rounded-full bg-slate-800 overflow-hidden" aria-hidden>
          <div className="absolute inset-y-0 bg-cyan-500/25" style={{ left: bar(budget.week_tss_min, budget.week_tss_max * 1.25), width: `calc(${bar(budget.week_tss_max, budget.week_tss_max * 1.25)} - ${bar(budget.week_tss_min, budget.week_tss_max * 1.25)})` }} />
          <div className="absolute inset-y-0 left-0 bg-cyan-400" style={{ width: bar(budget.done_tss, budget.week_tss_max * 1.25) }} />
          <div className={`absolute inset-y-0 ${over ? 'bg-amber-400/70' : 'bg-cyan-400/40'}`} style={{ left: bar(budget.done_tss, budget.week_tss_max * 1.25), width: bar(budget.booked_tss, budget.week_tss_max * 1.25) }} />
        </div>
        {over && (
          <p role="alert" className="flex items-start gap-1.5 text-[11px] text-amber-300">
            <AlertTriangle className="w-3.5 h-3.5 mt-px shrink-0" /> Done plus planned is {Math.round(budget.done_tss + budget.booked_tss)} TSS, above this week's limit of {budget.week_tss_max}. Trim or move a session.
          </p>
        )}
      </div>

      {contract.length > 0 && (
        <ul className="space-y-1.5">
          {contract.map(({ goal, metric, value, serving }) => {
            const flare = metric.kind === 'days_since_flare';
            const met = value >= metric.target;
            const rest = metric.kind === 'weekly_volume' || flare ? [] : serving;
            return (
              <li key={`${goal}:${metric.id}`} className="rounded-lg border border-white/10 bg-slate-900/50 px-3 py-2 text-xs">
                <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  {met ? <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" /> : <Circle className="w-3.5 h-3.5 text-slate-500" />}
                  <span className="font-semibold text-slate-200">{metric.name}</span>
                  <span className={met ? 'text-emerald-300' : 'text-slate-300'}>{progress(metric, value)}</span>
                  <span className="text-slate-500">· {goal}</span>
                </p>
                {!met && !flare && metric.kind === 'weekly_sessions' && (
                  <p className="mt-1 pl-5 text-[11px] text-slate-400">
                    {rest.length > 0 ? `Planned: ${rest.map((s) => `${dayLabel(s.session_date)} ${s.title}`).join(', ')}` : <span className="text-amber-300">No session planned for this yet</span>}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
};

const progress = (m: TrackingMetric, value: number) =>
  m.kind === 'days_since_flare' ? `${Math.round(value)} of ${m.target} days`
  : m.kind === 'weekly_volume' ? `${formatMetricValue(m, value).replace(/ .*/, '')} of ${formatMetricValue(m, m.target)}`
  : `${Math.round(value)} of ${m.target}`;
