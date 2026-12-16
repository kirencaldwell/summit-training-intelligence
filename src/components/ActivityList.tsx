import React, { useEffect, useState } from 'react';
import type { Activity, AthleteProfile, SportType } from '../types';
import { formatFeetFromMeters, formatMilesFromMeters, formatPacePerMile } from '../lib/units';
import { collectTags } from '../lib/tags';
import { RouteThumb } from './RouteThumb';
import { canImproveWithAi, resolveTss, type TssSource } from '../lib/trainingMath';
import type { GroupScore, ModelSummary } from '../lib/intensityModel';
import { ebikeCandidates } from '../lib/ebikeChecks';
import { movingCandidates } from '../lib/movingChecks';
import { Mountain, Bike, Compass, Footprints, PersonStanding, Dumbbell, ShieldAlert, Zap, Calendar, Search, Trash2, Tag, X, SlidersHorizontal } from 'lucide-react';

interface BulkEstimateState {
  running: boolean;
  done: number;
  total: number;
  failed: number;
  message?: string;
}

interface ActivityListProps {
  activities: Activity[];
  profile?: AthleteProfile | null;
  /** How the learned intensity model did on this athlete's data (see intensityModel.ts) */
  intensityModel?: ModelSummary;
  onSelectActivity: (activity: Activity) => void;
  onDeleteActivity: (activity: Activity) => Promise<void>;
  bulkEstimate?: BulkEstimateState;
  onBulkEstimate?: () => void;
  onCancelBulkEstimate?: () => void;
  /** Saves a route outline worked out for an older activity that had none */
  onRoutePreview?: (id: string, outline: string) => void;
  /** Looks at every ride never judged and tags the ones that pass the e-bike detector */
  onScanEbikes?: () => Promise<{ scanned: number; tagged: Activity[] }>;
  isScanningEbikes?: boolean;
  /** Works out the real moving time (without breaks) for activities that saved the whole elapsed time */
  onFixMovingTimes?: () => Promise<{ scanned: number; fixed: Activity[] }>;
  isFixingMovingTimes?: boolean;
}

export const ActivityList: React.FC<ActivityListProps> = ({
  activities,
  profile,
  intensityModel,
  onSelectActivity,
  onRoutePreview,
  onDeleteActivity,
  bulkEstimate,
  onBulkEstimate,
  onCancelBulkEstimate,
  onScanEbikes,
  isScanningEbikes = false,
  onFixMovingTimes,
  isFixingMovingTimes = false,
}) => {
  const [movingMessage, setMovingMessage] = useState('');
  const unmeasuredTimes = movingCandidates(activities).length;
  const [ebikeMessage, setEbikeMessage] = useState('');
  const unjudgedRides = ebikeCandidates(activities).length;
  // Where each activity's training load comes from, and how many the AI could still improve
  const loadProfile = profile ? { ftp: profile.ftp, lthr: profile.lthr, weight_kg: profile.weight_kg } : undefined;
  const sourceCounts: Record<TssSource, number> = { power: 0, ai: 0, model: 0, heart_rate: 0, baseline: 0 };
  let improvable = 0;
  for (const activity of activities) {
    sourceCounts[resolveTss(activity, loadProfile).source] += 1;
    if (canImproveWithAi(activity, loadProfile)) improvable += 1;
  }

  const [selectedSport, setSelectedSport] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [sortOrder, setSortOrder] = useState<'newest' | 'oldest'>('newest');
  const [deletingActivityId, setDeletingActivityId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState('');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const PAGE = 30;
  const [limit, setLimit] = useState(PAGE);

  const handleDelete = async (event: React.MouseEvent<HTMLButtonElement>, activity: Activity) => {
    event.stopPropagation();
    if (!window.confirm(`Delete "${activity.title}"? This cannot be undone.`)) return;

    setDeletingActivityId(activity.id);
    setDeleteError('');
    try {
      await onDeleteActivity(activity);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Activity could not be deleted.');
    } finally {
      setDeletingActivityId(null);
    }
  };

  const allTags = collectTags(activities);
  const toggleTag = (tag: string) =>
    setSelectedTags((prev) => prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag]);
  // Ignore selections for tags that no longer exist (e.g. after editing or deleting activities)
  const activeTags = selectedTags.filter((tag) => allTags.includes(tag));

  const sportsOptions = [
    { key: 'all', label: 'All Disciplines', icon: Compass },
    { key: 'cycling', label: 'Road / Zwift', icon: Bike },
    { key: 'skimo', label: 'Skimo', icon: Mountain },
    { key: 'backcountry_skiing', label: 'Backcountry Ski', icon: Mountain },
    { key: 'resort_skiing', label: 'Resort Ski', icon: Mountain },
    { key: 'scrambling', label: 'Peak Scramble', icon: Compass },
    { key: 'weighted_hiking', label: 'Weighted Hike', icon: Footprints },
    { key: 'running', label: 'Running', icon: PersonStanding },
    { key: 'workout', label: 'Workout / Gym', icon: Dumbbell },
  ];

  // Date range first: the totals panel follows only the dates, the list also follows sport, tags and search
  const localDay = (iso: string) => {
    const date = new Date(iso);
    if (!Number.isFinite(date.getTime())) return undefined;
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  };
  const activitiesInDateRange = activities.filter((act) => {
    const day = localDay(act.start_date);
    if (!day) return false;
    return (!dateFrom || day >= dateFrom) && (!dateTo || day <= dateTo);
  });

  const filteredActivities = activitiesInDateRange.filter((act) => {
    const matchesSport = selectedSport === 'all' || act.sport_type === selectedSport || (selectedSport === 'cycling' && act.sport_type === 'zwift');
    const query = searchQuery.toLowerCase();
    const matchesSearch = act.title.toLowerCase().includes(query) || (act.tags ?? []).some((t) => t.toLowerCase().includes(query));
    // Selected tags match any (case-insensitive)
    const matchesTags = activeTags.length === 0
      || (act.tags ?? []).some((t) => activeTags.some((sel) => sel.toLowerCase() === t.toLowerCase()));
    return matchesSport && matchesSearch && matchesTags;
  }).sort((first, second) => {
    const difference = new Date(first.start_date).getTime() - new Date(second.start_date).getTime();
    return sortOrder === 'newest' ? -difference : difference;
  });

  const activeFilterCount = (selectedSport !== 'all' ? 1 : 0) + activeTags.length + (dateFrom || dateTo ? 1 : 0) + (sortOrder !== 'newest' ? 1 : 0);
  useEffect(() => { setLimit(PAGE); }, [selectedSport, searchQuery, dateFrom, dateTo, sortOrder, selectedTags.join('|')]);

  const getSportBadgeColor = (sport: SportType) => {
    switch (sport) {
      case 'cycling':
      case 'zwift': return 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30';
      case 'skimo': return 'bg-sky-500/10 text-sky-400 border-sky-500/30';
      case 'backcountry_skiing': return 'bg-blue-500/10 text-blue-400 border-blue-500/30';
      case 'resort_skiing': return 'bg-pink-500/10 text-pink-400 border-pink-500/30';
      case 'scrambling': return 'bg-purple-500/10 text-purple-400 border-purple-500/30';
      case 'weighted_hiking': return 'bg-amber-500/10 text-amber-400 border-amber-500/30';
      case 'running': return 'bg-red-500/10 text-red-400 border-red-500/30';
      case 'workout': return 'bg-orange-500/10 text-orange-400 border-orange-500/30';
    }
  };

  return (
    <div className="space-y-4">
      {/* Search, with the other filters one tap away on a phone */}
      <div className="flex items-stretch gap-2">
        <div className="relative flex-1 sm:flex-none">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            placeholder="Search activities..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="min-h-11 w-full sm:w-64 bg-slate-900/80 border border-white/10 rounded-xl pl-9 pr-3 py-2 text-sm sm:text-xs text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500/50"
          />
        </div>
        <button
          type="button"
          onClick={() => setFiltersOpen((v) => !v)}
          aria-expanded={filtersOpen}
          className={`md:hidden min-h-11 inline-flex items-center gap-1.5 rounded-xl border px-3 text-xs font-semibold ${activeFilterCount > 0 ? 'border-cyan-500/40 bg-cyan-500/10 text-cyan-200' : 'border-white/10 bg-slate-900/60 text-slate-300'}`}
        >
          <SlidersHorizontal className="w-4 h-4" /> Filters{activeFilterCount > 0 ? ` · ${activeFilterCount}` : ''}
        </button>
      </div>

      <div className={`${filtersOpen ? 'space-y-3' : 'hidden'} md:block md:space-y-4`}>
        <div className="flex items-center gap-2 overflow-x-auto pb-1 scrollbar-none md:flex-wrap">
          {sportsOptions.map((opt) => {
            const Icon = opt.icon;
            const isSelected = selectedSport === opt.key;
            return (
              <button
                key={opt.key}
                onClick={() => setSelectedSport(opt.key)}
                className={`min-h-11 flex items-center space-x-1.5 px-3 py-2 rounded-lg text-xs font-semibold whitespace-nowrap transition-all ${
                  isSelected
                    ? 'bg-cyan-500 text-slate-950 shadow-md shadow-cyan-500/20 font-bold'
                    : 'bg-slate-900/60 text-slate-400 hover:text-white border border-white/5 hover:bg-white/5'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{opt.label}</span>
              </button>
            );
          })}
        </div>
      {/* Tag Filters */}
      {allTags.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium text-slate-400 flex items-center"><Tag className="w-3.5 h-3.5 mr-1" /> Tags</span>
          {allTags.map((tag) => {
            const isSelected = activeTags.includes(tag);
            return (
              <button
                key={tag}
                type="button"
                onClick={() => toggleTag(tag)}
                aria-pressed={isSelected}
                className={`rounded-full border px-3 py-1 text-xs font-semibold transition-all ${
                  isSelected
                    ? 'bg-cyan-500 text-slate-950 border-cyan-400'
                    : 'bg-slate-900/60 text-slate-300 border-white/10 hover:bg-white/5'
                }`}
              >
                {tag}
              </button>
            );
          })}
          {activeTags.length > 0 && (
            <button type="button" onClick={() => setSelectedTags([])} className="flex items-center gap-1 px-2 text-xs font-semibold text-cyan-300 hover:text-cyan-200">
              <X className="w-3 h-3" /> Clear tags
            </button>
          )}
        </div>
      )}

      <div className="grid grid-cols-2 sm:grid-cols-[1fr_1fr_auto_auto] items-end gap-3 border-b border-white/10 pb-4">
        <label className="min-w-0 text-xs font-medium text-slate-400">
          From
          <input
            type="date"
            value={dateFrom}
            max={dateTo || undefined}
            onChange={(event) => setDateFrom(event.target.value)}
            className="mt-1 min-h-11 w-full rounded-lg border border-white/10 bg-slate-900 px-3 text-sm text-white focus:border-cyan-500 focus:outline-none"
          />
        </label>
        <label className="min-w-0 text-xs font-medium text-slate-400">
          To
          <input
            type="date"
            value={dateTo}
            min={dateFrom || undefined}
            onChange={(event) => setDateTo(event.target.value)}
            className="mt-1 min-h-11 w-full rounded-lg border border-white/10 bg-slate-900 px-3 text-sm text-white focus:border-cyan-500 focus:outline-none"
          />
        </label>
        <label className="col-span-2 sm:col-span-1 text-xs font-medium text-slate-400">
          Sort by
          <select
            value={sortOrder}
            onChange={(event) => setSortOrder(event.target.value as 'newest' | 'oldest')}
            className="mt-1 min-h-11 w-full rounded-lg border border-white/10 bg-slate-900 px-3 text-sm text-white focus:border-cyan-500 focus:outline-none sm:min-w-36"
          >
            <option value="newest">Most recent</option>
            <option value="oldest">Oldest first</option>
          </select>
        </label>
        <div className="col-span-2 flex min-h-11 items-center justify-between sm:col-span-1 sm:justify-end sm:gap-3">
          <span className="text-xs text-slate-500">{filteredActivities.length} of {activities.length}</span>
          {(dateFrom || dateTo) && (
            <button
              type="button"
              onClick={() => { setDateFrom(''); setDateTo(''); }}
              className="min-h-11 px-3 text-xs font-semibold text-cyan-300 hover:text-cyan-200"
            >
              Clear dates
            </button>
          )}
        </div>
      </div>
      </div>

      {/* Training load sources: measured vs estimated, with a bulk AI estimate for the rest */}
      {activities.length > 0 && (sourceCounts.baseline + sourceCounts.heart_rate + sourceCounts.ai + sourceCounts.model > 0) && (
        <details open={bulkEstimate?.running ? true : undefined} className="rounded-xl border border-white/10 bg-slate-900/50 p-3">
          <summary className="cursor-pointer select-none text-xs font-semibold text-slate-300 min-h-8 flex items-center">Data tools <span className="ml-2 font-normal text-slate-500">load sources, moving time, e-bike scan</span></summary>
          <div className="mt-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-slate-300">
              <span className="font-semibold text-white">Training load:</span>{' '}
              {sourceCounts.power > 0 && <>{sourceCounts.power} from power · </>}
              {sourceCounts.ai > 0 && <>{sourceCounts.ai} AI-estimated · </>}
              {sourceCounts.model > 0 && <>{sourceCounts.model} from the learned model · </>}
              {sourceCounts.heart_rate > 0 && <>{sourceCounts.heart_rate} from heart rate · </>}
              {sourceCounts.baseline} rough estimates
            </p>
            {onBulkEstimate && (
              bulkEstimate?.running ? (
                <button type="button" onClick={onCancelBulkEstimate} className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-xs font-semibold text-slate-200">
                  Stop
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onBulkEstimate}
                  disabled={improvable === 0}
                  className="px-3 py-1.5 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-300 border border-cyan-500/30 text-xs font-semibold disabled:opacity-50"
                  title="Ask the coach to estimate intensity from each activity's data and notes"
                >
                  {improvable > 0 ? `Estimate ${improvable} with AI` : 'Nothing left to estimate'}
                </button>
              )
            )}
          </div>
          {onFixMovingTimes && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/5 pt-2">
              <p className="text-[11px] text-slate-400 min-w-0 flex-1 basis-56">
                <span className="font-semibold text-white">Moving time:</span>{' '}
                {movingMessage || (unmeasuredTimes > 0
                  ? `${unmeasuredTimes} ${unmeasuredTimes === 1 ? 'activity has' : 'activities have'} not been checked for breaks. Moving time leaves out time spent stopped; training load and the coach use it.`
                  : 'Every activity has been checked. New ones are measured as they are imported.')}
              </p>
              <button
                type="button"
                disabled={isFixingMovingTimes || unmeasuredTimes === 0}
                onClick={async () => {
                  setMovingMessage('');
                  const r = await onFixMovingTimes();
                  setMovingMessage(r.scanned === 0 ? 'Nothing to check.' : `Checked ${r.scanned} ${r.scanned === 1 ? 'activity' : 'activities'}: ${r.fixed.length === 0 ? 'none had real breaks to remove' : `corrected ${r.fixed.length}`}.`);
                }}
                className="px-3 py-1.5 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-300 border border-cyan-500/30 text-xs font-semibold disabled:opacity-50"
              >
                {isFixingMovingTimes ? 'Measuring…' : 'Measure moving time'}
              </button>
            </div>
          )}
          {onScanEbikes && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/5 pt-2">
              <p className="text-[11px] text-slate-400 min-w-0 flex-1 basis-56">
                <span className="font-semibold text-white">E-bike rides:</span>{' '}
                {ebikeMessage || (unjudgedRides > 0
                  ? `${unjudgedRides} ${unjudgedRides === 1 ? 'ride has' : 'rides have'} not been checked for motor assist. Rides that pass the detector are tagged e-bike.`
                  : 'Every ride has been checked. New rides are checked as they arrive.')}
              </p>
              <button
                type="button"
                disabled={isScanningEbikes || unjudgedRides === 0}
                onClick={async () => {
                  setEbikeMessage('');
                  const r = await onScanEbikes();
                  setEbikeMessage(r.scanned === 0 ? 'Nothing to check.' : `Checked ${r.scanned} ${r.scanned === 1 ? 'ride' : 'rides'}: ${r.tagged.length === 0 ? 'none looked like an e-bike' : `${r.tagged.length} tagged as e-bike`}.`);
                }}
                className="px-3 py-1.5 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-300 border border-cyan-500/30 text-xs font-semibold disabled:opacity-50"
              >
                {isScanningEbikes ? 'Checking…' : 'Detect e-bike rides'}
              </button>
            </div>
          )}
          {bulkEstimate?.running && (
            <div className="space-y-1">
              <div className="h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
                <div className="h-full bg-cyan-400 transition-all" style={{ width: `${bulkEstimate.total ? ((bulkEstimate.done + bulkEstimate.failed) / bulkEstimate.total) * 100 : 0}%` }} />
              </div>
              <p className="text-[11px] text-slate-400">
                {bulkEstimate.done + bulkEstimate.failed} of {bulkEstimate.total}
                {bulkEstimate.failed > 0 ? ` (${bulkEstimate.failed} failed)` : ''}. Results save as they arrive, so you can stop and resume.
              </p>
            </div>
          )}
          {!bulkEstimate?.running && bulkEstimate && bulkEstimate.total > 0 && (
            <p role="status" className={`text-[11px] ${bulkEstimate.message || bulkEstimate.failed > 0 ? 'text-amber-300' : 'text-emerald-400'}`}>
              Estimated {bulkEstimate.done} of {bulkEstimate.total}{bulkEstimate.failed > 0 ? `, ${bulkEstimate.failed} failed` : ''}.
              {bulkEstimate.message ? ` ${bulkEstimate.message}` : ''}
            </p>
          )}
          {intensityModel && <LearnedModelNote summary={intensityModel} />}
          <p className="text-[10px] text-slate-500">
            Loads marked ~ are estimates. Rough ones come from duration, terrain and pack weight until you add notes or run the AI estimate.
          </p>
        </div>
        </details>
      )}

      {deleteError && <p role="alert" className="text-sm text-rose-300">{deleteError}</p>}

      {/* Activity Card Feed */}
      {filteredActivities.length > 0 ? (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {filteredActivities.slice(0, limit).map((act) => {
          const isToday = localDay(act.start_date) === localDay(new Date().toISOString());
          return (
            <div
              key={act.id}
              onClick={() => onSelectActivity(act)}
              className={`glass-panel-interactive rounded-2xl p-3 md:p-5 cursor-pointer flex flex-col justify-between space-y-2 md:space-y-4 ${isToday ? '!border-emerald-500/40 !bg-emerald-500/5' : ''}`}
            >
              <div>
                <div className="mb-3 empty:hidden max-md:hidden"><RouteThumb activity={act} onResolved={onRoutePreview} /></div>
                {/* Header Badge */}
                <div className="flex items-center justify-between mb-1 md:mb-2">
                  <span className={`text-[10px] font-bold uppercase px-2.5 py-0.5 rounded-full border ${getSportBadgeColor(act.sport_type)}`}>
                    {act.sport_type.replace('_', ' ')}
                  </span>
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] text-slate-400 flex items-center">
                      <Calendar className="w-3 h-3 mr-1" />
                      {isToday ? <span className="font-semibold text-emerald-300">Today</span> : new Date(act.start_date).toLocaleDateString([], { month: 'short', day: 'numeric' })}
                    </span>
                    <button
                      type="button"
                      onClick={(event) => void handleDelete(event, act)}
                      disabled={deletingActivityId === act.id}
                      aria-label={`Delete ${act.title}`}
                      title="Delete activity"
                      className="max-md:hidden min-h-11 min-w-11 flex items-center justify-center rounded-md text-slate-400 hover:text-rose-300 hover:bg-rose-500/10 disabled:opacity-50"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                <h3 className="text-base font-bold text-white group-hover:text-cyan-400 transition-colors line-clamp-1">
                  {act.title}
                </h3>

                {(act.tags?.length ?? 0) > 0 && (
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {act.tags!.map((tag) => (
                      <span key={tag} className="rounded-full bg-cyan-500/10 border border-cyan-500/25 px-2 py-0.5 text-[10px] text-cyan-200">
                        {tag}
                      </span>
                    ))}
                  </div>
                )}

                {act.gear_notes && (
                  <p className="text-xs text-slate-400 mt-1 line-clamp-1">
                    {act.gear_notes}
                  </p>
                )}
              </div>

              {/* Stats Row */}
              <p className="md:hidden text-xs text-slate-400">
                {formatMilesFromMeters(act.distance_meters)} · {act.sport_type === 'running' ? formatPacePerMile(act.moving_time_seconds || act.duration_seconds, act.distance_meters) : formatFeetFromMeters(act.total_elevation_gain_m)} ·{' '}
                <span className="font-semibold text-amber-400">{(() => {
                  const load = resolveTss(act, loadProfile);
                  return load.tss > 0 ? `TSS ${load.source === 'power' ? '' : '~'}${Math.round(load.tss)}` : 'TSS N/A';
                })()}</span>
              </p>
              <div className="max-md:hidden grid grid-cols-3 gap-2 pt-3 border-t border-white/5 text-center">
                <div>
                  <span className="text-[10px] text-slate-500 uppercase font-medium">Dist</span>
                  <p className="text-xs font-extrabold text-slate-200">{formatMilesFromMeters(act.distance_meters)}</p>
                </div>

                {act.sport_type === 'running' ? (
                  <div>
                    <span className="text-[10px] text-slate-500 uppercase font-medium">Pace</span>
                    <p className="text-xs font-extrabold text-slate-200">{formatPacePerMile(act.moving_time_seconds || act.duration_seconds, act.distance_meters)}</p>
                  </div>
                ) : (
                  <div>
                    <span className="text-[10px] text-slate-500 uppercase font-medium">Elev</span>
                    <p className="text-xs font-extrabold text-slate-200">{formatFeetFromMeters(act.total_elevation_gain_m)}</p>
                  </div>
                )}

                <div>
                  <span className="text-[10px] text-slate-500 uppercase font-medium">TSS</span>
                  <p className="text-xs font-extrabold text-amber-400 flex items-center justify-center">
                    <Zap className="w-3 h-3 mr-0.5 inline" />
                    {(() => {
                      const load = resolveTss(act, loadProfile);
                      return load.tss > 0 ? `${load.source === 'power' ? '' : '~'}${Math.round(load.tss)}` : 'N/A';
                    })()}
                  </p>
                </div>
              </div>

              {/* Knee Alert Pill if any */}
              {(act.knee_discomfort_level || 0) > 0 && (
                <div className="flex items-center space-x-1.5 text-[10px] text-amber-400 bg-amber-500/10 border border-amber-500/20 px-2.5 py-1 rounded-lg">
                  <ShieldAlert className="w-3 h-3 flex-shrink-0 text-amber-400" />
                  <span>Knee Discomfort Rating: {act.knee_discomfort_level}/10</span>
                </div>
              )}
            </div>
          );
        })}
        </div>
      ) : (
        <div className="border-t border-white/10 py-12 text-center text-sm text-slate-400">
          No activities match these filters.
        </div>
      )}
      {filteredActivities.length > limit && (
        <button type="button" onClick={() => setLimit((n) => n + PAGE)} className="w-full min-h-11 rounded-xl border border-white/10 bg-slate-900/60 text-sm font-semibold text-cyan-300 hover:bg-white/5">
          Show more ({filteredActivities.length - limit} left)
        </button>
      )}
    </div>
  );
};

const fmtIf = (n: number) => n.toFixed(2);

function scoreLine(label: string, score: GroupScore | undefined, vsWhat: string) {
  if (!score) return null;
  return (
    <li key={label}>
      <span className="text-slate-200">{label}</span> ({score.rows}): typically off by {fmtIf(score.modelError)} intensity
      vs {fmtIf(score.formulaError)} for the {vsWhat}
      {score.trusted ? '' : ', not clearly better'}
    </li>
  );
}

/** What the learned intensity model has learned from this athlete's activities, and how far to trust it. */
const LearnedModelNote: React.FC<{ summary: ModelSummary }> = ({ summary }) => (
  <details className="group text-[11px]">
    <summary className="cursor-pointer select-none list-none flex items-start gap-1.5 text-slate-300 min-h-6">
      <span className={`mt-1 h-2 w-2 shrink-0 rounded-full ${summary.status === 'ready' ? 'bg-emerald-400' : 'bg-slate-500'}`} aria-hidden="true" />
      <span>
        <span className="font-semibold text-white">Learned model: </span>
        {summary.message}
        <span className="text-cyan-400 group-open:hidden"> Details</span>
      </span>
    </summary>
    <div className="mt-2 ml-3.5 space-y-1.5 text-slate-400 leading-relaxed">
      <p>
        It learns from {summary.powerRows} activities with a power meter and {summary.aiRows} the AI has estimated, using only
        what an activity without power would have (heart rate, speed, climbing, duration, pack weight, effort rating, e-bike assist).
        Errors are measured on activities it was not trained on. An intensity of 1.0 is a threshold effort; 0.1 of intensity is roughly 15 to 25 TSS per hour.
      </p>
      {(summary.vsPower || summary.vsAi || summary.ebike) && (
        <ul className="list-disc list-inside space-y-0.5">
          {scoreLine('Against measured power', summary.vsPower, 'heart-rate formula')}
          {scoreLine('Against the AI estimates', summary.vsAi, 'heart-rate formula')}
          {scoreLine('E-bike rides', summary.ebike, 'heart-rate formula')}
        </ul>
      )}
      <p className="text-slate-500">
        Matching the AI is not the same as being right: where there is no power meter it can only be as good as the AI it learned from.
        Re-run "Estimate with AI" on an activity to override the model for it.
      </p>
    </div>
  </details>
);
