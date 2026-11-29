import React, { useMemo, useState } from 'react';
import { useIsDesktop } from '../lib/useMediaQuery';
import type { Activity, Goal, AthleteProfile, PMCDayPoint, TrainingSession } from '../types';
import { Zap, Calendar, ArrowUpRight, TrendingUp, Sparkles, ChevronRight, Activity as ActivityIcon } from 'lucide-react';
import { PerformanceManagementChart } from './PerformanceManagementChart';
import { formatFeetFromMeters, formatMilesFromKm, formatMilesFromMeters } from '../lib/units';
import { calculatePMC, resolveTss } from '../lib/trainingMath';
import { DEFAULT_PMC_PRESET, PMC_PRESETS, describePmcRange, selectPmcRange, type PmcPreset } from '../lib/pmcRange';
import { NextSessionsPreview, type AppTab } from './TrainingWeekSection';
import { GoalReadinessPanel } from './GoalReadinessPanel';
import type { GoalReadinessAssessment } from '../lib/goalReadiness';

interface DashboardOverviewProps {
  profile: AthleteProfile;
  goals: Goal[];
  activities: Activity[];
  pmcData: PMCDayPoint[];
  trainingSessions: TrainingSession[];
  onOpenActivity: (activity: Activity) => void;
  onNavigateTab: (tab: AppTab) => void;
  onOpenProfile?: () => void;
  /** Opens the home service's morning message */
  onOpenToday?: () => void;
  onAssessGoalReadiness?: (goalId: string) => Promise<{ assessment: GoalReadinessAssessment; synced: boolean }>;
}

export const DashboardOverview: React.FC<DashboardOverviewProps> = ({
  profile,
  goals,
  activities,
  pmcData,
  trainingSessions,
  onOpenActivity,
  onNavigateTab,
  onOpenProfile,
  onOpenToday,
  onAssessGoalReadiness,
}) => {
  const desktop = useIsDesktop();
  // The fitness chart has its own date range (default 90 days); the tiles above always use the recent 90 days
  const [chartPreset, setChartPreset] = useState<PmcPreset>(DEFAULT_PMC_PRESET);
  const [chartFrom, setChartFrom] = useState('');
  const [chartTo, setChartTo] = useState('');
  const fullPmc = useMemo(() => calculatePMC(activities, 3650, profile), [activities, profile]);
  const chartRange = { preset: chartPreset, from: chartFrom || undefined, to: chartTo || undefined };
  const chartData = useMemo(
    () => selectPmcRange(fullPmc, { preset: chartPreset, from: chartFrom || undefined, to: chartTo || undefined }),
    [fullPmc, chartPreset, chartFrom, chartTo],
  );
  const isCustomRange = Boolean(chartFrom || chartTo);

  const latestPmc = pmcData[pmcData.length - 1] || { ctl: 0, atl: 0, tsb: 0, tss: 0, date: '' };
  const previousWeekPmc = pmcData[Math.max(0, pmcData.length - 8)] || latestPmc;
  const hasTrainingLoad = activities.some((activity) => resolveTss(activity, profile).tss > 0);
  const weeklyDelta = (current: number, previous: number) => {
    const delta = Math.round((current - previous) * 10) / 10;
    return `${delta > 0 ? '+' : ''}${delta} vs last week`;
  };
  const formLabel = latestPmc.tsb < -20
    ? 'High fatigue'
    : latestPmc.tsb > 15
    ? 'Fresh'
    : hasTrainingLoad ? 'Building' : 'No load data';
  const priorityGoal = goals.find((g) => g.status === 'ACTIVE') || goals[0];

  // Days remaining calculation (only when the goal has a target date)
  const daysRemaining = priorityGoal?.target_date
    ? Math.max(0, Math.ceil((new Date(priorityGoal.target_date).getTime() - new Date().getTime()) / (1000 * 3600 * 24)))
    : null;

  // Recent 4 activities
  const recentActivities = activities.slice(0, desktop ? 4 : 3);


  return (
    <div className="flex flex-col gap-4 xl:gap-6">
      {onOpenToday && (
        <button type="button" onClick={onOpenToday} className="order-first flex min-h-11 items-center justify-between gap-3 rounded-2xl border border-cyan-500/30 bg-cyan-500/10 px-4 text-sm font-semibold text-cyan-100 hover:bg-cyan-500/20">
          <span>This morning's message</span>
          <ChevronRight className="w-4 h-4" />
        </button>
      )}

      {/* Missing thresholds: point the athlete to their profile */}
      {onOpenProfile && (!profile.lthr || !profile.ftp || !profile.weight_kg) && (
        <div className="order-first flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-2xl border border-cyan-500/30 bg-cyan-500/10 p-4">
          <p className="text-xs text-cyan-100 leading-relaxed">
            <span className="font-semibold text-white">Finish your profile.</span>{' '}
            Add your {[!profile.lthr && 'LTHR', !profile.ftp && 'FTP', !profile.weight_kg && 'weight'].filter(Boolean).join(', ')} so training load, fitness and fatigue are calculated accurately.
          </p>
          <button
            type="button"
            onClick={onOpenProfile}
            className="min-h-10 flex-shrink-0 px-4 py-2 rounded-xl bg-cyan-500 text-slate-950 text-xs font-bold hover:opacity-90"
          >
            Open profile
          </button>
        </div>
      )}

      {/* Target Goal Milestone Hero Banner */}
      {priorityGoal && (
        <div className="max-xl:hidden xl:order-1 relative overflow-hidden rounded-3xl glass-panel border border-cyan-500/30 p-6 sm:p-8 bg-gradient-to-r from-slate-950 via-slate-900 to-cyan-950/60 shadow-2xl">
          <div className="absolute top-0 right-0 -mt-12 -mr-12 w-64 h-64 rounded-full bg-cyan-500/10 blur-3xl pointer-events-none" />
          <div className="absolute bottom-0 left-1/3 -mb-12 w-64 h-64 rounded-full bg-amber-500/10 blur-3xl pointer-events-none" />

          <div className="relative z-10 flex flex-col lg:flex-row items-start lg:items-center justify-between gap-6">
            <div className="space-y-3 max-w-2xl">
              <div className="flex items-center space-x-2">
                <span className="text-xs font-extrabold px-3 py-1 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/30 uppercase tracking-widest flex items-center">
                  <Sparkles className="w-3.5 h-3.5 mr-1" />
                  Upcoming Priority Goal
                </span>
                {priorityGoal.target_date && (
                  <span className="text-xs text-cyan-400 font-mono flex items-center">
                    <Calendar className="w-3.5 h-3.5 mr-1" />
                    {priorityGoal.target_date}
                  </span>
                )}
              </div>

              <h1 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight">
                {priorityGoal.name}
              </h1>

              <p className="text-sm text-slate-300 leading-relaxed">
                {(priorityGoal.objective_summary || priorityGoal.notes) && (
                  <><span className="text-amber-300 font-semibold">Objective:</span> "{priorityGoal.objective_summary || priorityGoal.notes}"</>
                )}
              </p>

              {/* Specs Pills */}
              <div className="flex flex-wrap items-center gap-3 pt-1">
                {!!priorityGoal.target_distance_km && (
                  <div className="px-3 py-1.5 rounded-xl bg-slate-900/80 border border-white/10 text-xs text-slate-200 font-medium">
                    Distance: <span className="font-bold text-white">{formatMilesFromKm(priorityGoal.target_distance_km)}</span>
                  </div>
                )}
                {!!priorityGoal.target_elevation_m && (
                  <div className="px-3 py-1.5 rounded-xl bg-slate-900/80 border border-white/10 text-xs text-slate-200 font-medium">
                    Elevation Gain: <span className="font-bold text-white">{formatFeetFromMeters(priorityGoal.target_elevation_m)}</span>
                  </div>
                )}
                {!!priorityGoal.target_power_watts && (
                  <div className="px-3 py-1.5 rounded-xl bg-slate-900/80 border border-white/10 text-xs text-slate-200 font-medium">
                    Target Power: <span className="font-bold text-amber-400">{priorityGoal.target_power_watts} W</span>
                  </div>
                )}
              </div>
            </div>

            {/* Countdown Badge */}
            <div className="flex flex-col items-center justify-center p-6 rounded-2xl bg-slate-900/80 border border-white/10 text-center w-full lg:w-72 shadow-lg">
              <span className="text-xs text-slate-400 uppercase font-semibold tracking-wider">Countdown</span>
              <div className="text-4xl font-black text-cyan-400 font-mono my-1">
                {daysRemaining ?? '—'} {daysRemaining !== null && <span className="text-sm font-normal text-slate-400">days</span>}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* On a phone the goal is one line with its countdown */}
      {priorityGoal && (
        <div className="xl:hidden order-2 flex items-center justify-between gap-3 rounded-2xl border border-cyan-500/20 bg-slate-900/60 px-4 py-3">
          <div className="min-w-0">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-amber-300">Priority goal</p>
            <p className="truncate text-sm font-bold text-white">{priorityGoal.name}</p>
            {priorityGoal.target_date && <p className="text-[11px] text-slate-400">{priorityGoal.target_date}</p>}
          </div>
          {daysRemaining !== null && (
            <div className="shrink-0 text-right">
              <p className="text-2xl font-black leading-none text-cyan-400 font-mono">{daysRemaining}</p>
              <p className="text-[10px] text-slate-400">days</p>
            </div>
          )}
        </div>
      )}

      {/* On-request holistic readiness for the priority goal */}
      {priorityGoal && onAssessGoalReadiness && (
        <details open={desktop} className="order-4 xl:order-2 group max-xl:rounded-2xl max-xl:border max-xl:border-white/10 max-xl:bg-slate-900/40 max-xl:px-4">
          <summary className="xl:hidden cursor-pointer select-none list-none flex items-center justify-between min-h-11">
            <span className="text-sm font-bold text-white">Goal readiness</span>
            <span className="text-xs font-semibold text-cyan-400 group-open:hidden">Open</span>
          </summary>
          <div className="max-xl:pb-3"><GoalReadinessPanel goal={priorityGoal} onAssess={onAssessGoalReadiness} /></div>
        </details>
      )}

      {/* PMC Key Performance Metrics */}
      <div className="order-3 xl:order-3 grid grid-cols-3 gap-2 xl:gap-4">
        {/* CTL Fitness */}
        <div className="glass-panel p-3 xl:p-5 rounded-2xl border-white/10 space-y-1">
          <span className="text-[10px] xl:text-xs font-semibold text-slate-400 uppercase tracking-wider flex items-center">
            <TrendingUp className="w-4 h-4 mr-1 text-cyan-400 max-xl:hidden" /> Fitness <span className="ml-1 xl:hidden normal-case text-slate-500">CTL</span><span className="max-xl:hidden ml-1">(CTL)</span>
          </span>
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-2xl xl:text-3xl font-extrabold text-white">{latestPmc.ctl}</span>
            <span className="max-xl:hidden text-xs text-emerald-400 font-bold">{hasTrainingLoad ? weeklyDelta(latestPmc.ctl, previousWeekPmc.ctl) : 'No TSS history'}</span>
          </div>
          <p className="max-xl:hidden text-[11px] text-slate-400">Calculated from activity TSS (42-day load)</p>
        </div>

        {/* ATL Fatigue */}
        <div className="glass-panel p-3 xl:p-5 rounded-2xl border-white/10 space-y-1">
          <span className="text-[10px] xl:text-xs font-semibold text-slate-400 uppercase tracking-wider flex items-center">
            <Zap className="w-4 h-4 mr-1 text-rose-400 max-xl:hidden" /> Fatigue <span className="ml-1 xl:hidden normal-case text-slate-500">ATL</span><span className="max-xl:hidden ml-1">(ATL)</span>
          </span>
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-2xl xl:text-3xl font-extrabold text-white">{latestPmc.atl}</span>
            <span className="max-xl:hidden text-xs text-rose-400 font-bold">{hasTrainingLoad ? weeklyDelta(latestPmc.atl, previousWeekPmc.atl) : 'No TSS history'}</span>
          </div>
          <p className="max-xl:hidden text-[11px] text-slate-400">Current Fatigue (7-day rolling avg)</p>
        </div>

        {/* TSB Form */}
        <div className="glass-panel p-3 xl:p-5 rounded-2xl border-white/10 space-y-1">
          <span className="text-[10px] xl:text-xs font-semibold text-slate-400 uppercase tracking-wider flex items-center">
            <ActivityIcon className="w-4 h-4 mr-1 text-amber-400 max-xl:hidden" /> Form <span className="ml-1 xl:hidden normal-case text-slate-500">TSB</span><span className="max-xl:hidden ml-1">(TSB)</span>
          </span>
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className={`text-2xl xl:text-3xl font-extrabold ${latestPmc.tsb >= 0 ? 'text-emerald-400' : 'text-amber-400'}`}>
              {latestPmc.tsb > 0 ? `+${latestPmc.tsb}` : latestPmc.tsb}
            </span>
            <span className="text-[10px] xl:text-xs text-amber-400 font-bold">{formLabel}</span>
          </div>
          <p className="max-xl:hidden text-[11px] text-slate-400">Form Balance (CTL - ATL)</p>
        </div>
      </div>

      <div className="order-1 xl:order-4"><NextSessionsPreview sessions={trainingSessions} onNavigateTab={onNavigateTab} /></div>

      {/* Main Charts Section */}
      <details open={desktop} className="order-5 glass-panel p-4 xl:p-6 rounded-2xl border-white/10 group">
        <summary className="cursor-pointer select-none list-none flex items-center justify-between min-h-9 xl:pointer-events-none">
          <h2 className="text-lg font-bold text-white">Fitness chart</h2>
          <span className="text-xs font-semibold text-cyan-400 xl:hidden group-open:hidden">Show</span>
        </summary>
        <div className="mt-3 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-3">
          <div>
            <h2 className="sr-only">Fitness, Fatigue & Form</h2>
            <p className="text-xs text-slate-400">{describePmcRange(chartRange)} · exponential load profile (CTL / ATL / TSB)</p>
          </div>
          <div className="flex flex-col sm:flex-row sm:items-end gap-3">
            <div role="group" aria-label="Chart date range" className="flex flex-wrap gap-1.5">
              {PMC_PRESETS.map((preset) => {
                const selected = !isCustomRange && chartPreset === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => { setChartPreset(preset.id); setChartFrom(''); setChartTo(''); }}
                    className={`min-h-9 px-3 rounded-lg border text-xs font-semibold transition-all ${
                      selected
                        ? 'bg-cyan-500/20 border-cyan-500/40 text-cyan-200'
                        : 'border-white/10 text-slate-400 hover:text-white hover:bg-white/5'
                    }`}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>
            <div className="flex items-end gap-2">
              <label className="text-[11px] font-medium text-slate-400">
                From
                <input
                  type="date"
                  value={chartFrom}
                  max={chartTo || undefined}
                  onChange={(event) => setChartFrom(event.target.value)}
                  className="mt-0.5 block min-h-9 rounded-lg border border-white/10 bg-slate-900 px-2 text-xs text-white focus:border-cyan-500 focus:outline-none"
                />
              </label>
              <label className="text-[11px] font-medium text-slate-400">
                To
                <input
                  type="date"
                  value={chartTo}
                  min={chartFrom || undefined}
                  onChange={(event) => setChartTo(event.target.value)}
                  className="mt-0.5 block min-h-9 rounded-lg border border-white/10 bg-slate-900 px-2 text-xs text-white focus:border-cyan-500 focus:outline-none"
                />
              </label>
              {isCustomRange && (
                <button
                  type="button"
                  onClick={() => { setChartFrom(''); setChartTo(''); }}
                  className="min-h-9 px-2 text-xs font-semibold text-slate-400 hover:text-white"
                >
                  Reset
                </button>
              )}
            </div>
          </div>
        </div>
        {chartData.length > 0 ? (
          <PerformanceManagementChart data={chartData} />
        ) : (
          <div className="flex h-72 items-center justify-center rounded-lg border border-dashed border-white/10 px-4 text-center text-sm text-slate-400">
            No training load in this date range.
          </div>
        )}
        </div>
      </details>

      {/* Recent Activity Feed */}
      <div className="order-6 glass-panel p-4 xl:p-6 rounded-2xl border-white/10 space-y-3 xl:space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-lg font-bold text-white">Recent activities</h2>
            <p className="hidden xl:block text-xs text-slate-400">Road Cycling, Skimo, Peak Scrambles & Weighted Hikes</p>
          </div>
          <button
            onClick={() => onNavigateTab('activities')}
            className="flex items-center text-xs font-bold text-cyan-400 hover:text-cyan-300"
          >
            <span>View all</span>
            <ChevronRight className="w-4 h-4 ml-0.5" />
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {recentActivities.map((act) => {
            const d = new Date(act.start_date);
            const isToday = new Date().toDateString() === d.toDateString();
            return (
            <div
              key={act.id}
              onClick={() => onOpenActivity(act)}
              className={`p-3 xl:p-4 rounded-xl border cursor-pointer transition-all flex items-center justify-between ${isToday ? 'bg-emerald-500/5 border-emerald-500/40' : 'bg-slate-900/60 border-white/5 hover:border-cyan-500/30'}`}
            >
              <div>
                <span className={`text-[10px] font-bold uppercase ${isToday ? 'text-emerald-300' : 'text-cyan-400'}`}>
                  {isToday ? 'Today · ' : ''}{act.sport_type.replace('_', ' ')}
                </span>
                <h4 className="text-sm font-bold text-white">{act.title}</h4>
                <p className="text-xs text-slate-400">
                  {formatMilesFromMeters(act.distance_meters)} | {formatFeetFromMeters(act.total_elevation_gain_m)} gain | TSS: {(() => {
                    const load = resolveTss(act, profile);
                    return load.tss > 0 ? `${load.source === 'power' ? '' : '~'}${Math.round(load.tss)}` : 'N/A';
                  })()}
                </p>
              </div>
              <ArrowUpRight className="w-4 h-4 text-slate-500" />
            </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
