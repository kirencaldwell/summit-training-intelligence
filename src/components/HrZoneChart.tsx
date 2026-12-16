import React, { useMemo } from 'react';
import type { Activity, AthleteProfile } from '../types';
import { hrZoneTimes } from '../lib/hrZoneTime';

const ZONE_COLORS = ['#64748B', '#34D399', '#FBBF24', '#F97316', '#F43F5E'];
const minutes = (sec: number) => `${Math.round(sec / 60)} min`;

/** Time in each of the athlete's heart-rate zones, for any activity with a heart-rate recording. */
export const HrZoneChart: React.FC<{ activity: Activity; profile?: AthleteProfile | null }> = ({ activity, profile }) => {
  const zones = useMemo(() => hrZoneTimes(activity.streams_data, profile?.lthr), [activity.streams_data, profile?.lthr]);
  const total = zones.reduce((t, z) => t + z.seconds, 0);
  if (total === 0) return null;
  return (
    <div className="rounded-xl border border-white/10 bg-slate-900/40 p-4">
      <h3 className="text-sm font-semibold text-slate-300 mb-2">Heart-rate zones</h3>
      <ul className="space-y-1.5">
        {zones.map((z, i) => {
          const pct = Math.round((z.seconds / total) * 100);
          return (
            <li key={z.zone} className="text-[11px] text-slate-300">
              <div className="flex justify-between tabular-nums">
                <span>{z.zone} {z.name} <span className="text-slate-500">({z.min ?? '<'}{z.min !== null && z.max !== null ? '–' : ''}{z.max ?? '+'} bpm)</span></span>
                <span>{minutes(z.seconds)} · {pct}%</span>
              </div>
              <div className="h-1.5 rounded bg-white/5 mt-0.5">
                <div className="h-1.5 rounded" style={{ width: `${pct}%`, backgroundColor: ZONE_COLORS[i] ?? '#94A3B8' }} />
              </div>
            </li>
          );
        })}
      </ul>
      {!profile?.lthr && <p className="mt-2 text-[10px] text-slate-500">Set your threshold heart rate (LTHR) in the profile for these zones.</p>}
    </div>
  );
};
