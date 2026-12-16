import React, { useMemo, useState } from 'react';
import { ComposedChart, Area, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid } from 'recharts';
import type { Activity, AthleteProfile } from '../types';
import { analyzeRun, formatPace, RUN_KMH } from '../lib/runAnalysis';
import { kmhToMph, roundTo } from '../lib/units';

interface RunAnalysisProps {
  activity: Activity;
  profile?: AthleteProfile | null;
}

const tooltipStyle = {
  backgroundColor: 'rgba(15, 23, 42, 0.95)',
  borderColor: 'rgba(255, 255, 255, 0.15)',
  borderRadius: '0.5rem',
  fontSize: '11px',
};

const clock = (sec: number) => {
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
};
const minutes = (sec: number) => `${Math.round(sec / 60)} min`;
const paceTick = (v: number) => `${Math.floor(v)}:${String(Math.round((v % 1) * 60)).padStart(2, '0')}`;

const ZONE_COLORS = ['#64748B', '#34D399', '#FBBF24', '#F97316', '#F43F5E'];

/** Running in place of the ride analysis: pace and heart rate over time, run versus walk, mile splits, HR zones. */
export const RunAnalysis: React.FC<RunAnalysisProps> = ({ activity, profile }) => {
  const streams = activity.streams_data;
  const run = useMemo(() => analyzeRun(streams, { lthr: profile?.lthr }), [streams, profile?.lthr]);
  const [showStretches, setShowStretches] = useState(false);
  if (!run) return null;

  const hasPace = run.series.some((p) => p.pace_min_per_mi !== undefined);
  const hasHr = run.series.some((p) => p.hr !== undefined);
  const elevations = run.series.map((p) => p.elevation_ft).filter((v): v is number => v !== undefined);
  const elevLow = elevations.reduce((m, v) => (v < m ? v : m), Infinity);
  const elevHigh = elevations.reduce((m, v) => (v > m ? v : m), -Infinity);
  const hasElevation = elevations.length > 10 && elevHigh - elevLow >= 15;
  const zoneTotal = run.hr_zones.reduce((t, z) => t + z.seconds, 0);
  const rw = run.run_walk;
  const isRunWalk = rw !== undefined && rw.walking_s >= 60 && rw.run_stretches >= 2;

  return (
    <div className="space-y-4">
      {/* Run / walk summary */}
      {rw && (
        <div className="rounded-xl border border-red-500/20 bg-red-500/5 p-4">
          <h3 className="text-sm font-semibold text-red-300">{isRunWalk ? 'Run / walk' : 'Running'}</h3>
          <p className="text-[11px] text-slate-500 mb-3">
            From the recorded speed: running is faster than {roundTo(kmhToMph(RUN_KMH), 1)} mph ({formatPace(3600 / kmhToMph(RUN_KMH))}), slower is walking.
          </p>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {([
              ['Running', minutes(rw.running_s), rw.run_stretches > 1 ? `${rw.run_stretches} stretches` : null],
              ['Run pace', formatPace(rw.avg_run_pace_s_per_mi), null],
              ['Walking', minutes(rw.walking_s), rw.walking_s > 0 ? formatPace(rw.avg_walk_pace_s_per_mi) : null],
              ['Cadence', run.avg_cadence_spm !== undefined ? `${run.avg_cadence_spm} spm` : '–', run.avg_cadence_spm !== undefined ? 'while running' : null],
            ] as [string, string, string | null][]).map(([label, value, sub]) => (
              <div key={label}>
                <p className="text-[10px] text-slate-500 uppercase tracking-wide">{label}</p>
                <p className="text-sm font-bold text-white tabular-nums">{value}</p>
                {sub && <p className="text-[11px] text-slate-400 tabular-nums">{sub}</p>}
              </div>
            ))}
          </div>
          {rw.stretches.length > 1 && (
            <div className="mt-3">
              <button type="button" onClick={() => setShowStretches((v) => !v)} className="text-[11px] text-slate-400 underline">
                {showStretches ? 'Hide' : 'Show'} each stretch
              </button>
              {showStretches && (
                <ul className="mt-2 space-y-1">
                  {rw.stretches.map((s) => (
                    <li key={s.start_s} className="text-[11px] text-slate-300 flex gap-2 tabular-nums">
                      <span className="text-slate-500 w-12 shrink-0">{clock(s.start_s)}</span>
                      <span className={`w-10 shrink-0 ${s.kind === 'run' ? 'text-red-300' : 'text-slate-400'}`}>{s.kind}</span>
                      <span className="w-12 shrink-0">{clock(s.seconds)}</span>
                      <span className="w-20 shrink-0">{formatPace(s.pace_s_per_mi)}</span>
                      <span>{s.avg_hr !== undefined ? `${s.avg_hr} bpm` : ''}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}

      {/* Pace and heart rate over time */}
      {(hasPace || hasHr) && (
        <div className="rounded-xl border border-white/10 bg-slate-900/40 p-4">
          <h3 className="text-sm font-semibold text-slate-300 mb-2">Pace & Heart Rate</h3>
          <div className="h-56">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={run.series} margin={{ top: 5, right: 5, left: -10, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.05)" />
                <XAxis dataKey="time" stroke="#64748B" tick={{ fontSize: 10 }} tickFormatter={(v) => clock(Number(v))} type="number" domain={['dataMin', 'dataMax']} />
                {/* Faster pace is a smaller number, so the axis is flipped: up is faster */}
                {hasPace && <YAxis yAxisId="pace" reversed stroke="#F87171" tick={{ fontSize: 10 }} tickFormatter={paceTick} domain={['dataMin', 'dataMax']} />}
                {hasHr && <YAxis yAxisId="hr" orientation="right" stroke="#F43F5E" tick={{ fontSize: 10 }} domain={['dataMin - 5', 'dataMax + 5']} />}
                {hasElevation && <YAxis yAxisId="elev" hide domain={[elevLow, elevHigh + (elevHigh - elevLow) * 2]} />}
                <Tooltip
                  contentStyle={tooltipStyle}
                  labelFormatter={(v) => clock(Number(v))}
                  formatter={(value, name) => [name === 'Pace' ? `${paceTick(Number(value))} /mi` : name === 'Elevation' ? `${Number(value).toLocaleString()} ft` : `${value} bpm`, name]}
                />
                {hasElevation && <Area yAxisId="elev" type="monotone" dataKey="elevation_ft" stroke="none" fill="#64748B" fillOpacity={0.25} name="Elevation" isAnimationActive={false} />}
                {hasPace && <Line yAxisId="pace" type="monotone" dataKey="pace_min_per_mi" stroke="#F87171" dot={false} strokeWidth={1.5} name="Pace" connectNulls={false} isAnimationActive={false} />}
                {hasHr && <Line yAxisId="hr" type="monotone" dataKey="hr" stroke="#FDA4AF" dot={false} strokeWidth={1} name="Heart rate" connectNulls={false} isAnimationActive={false} />}
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}

      <div className="grid sm:grid-cols-2 gap-4">
        {/* Mile splits */}
        {run.splits.length > 0 && (
          <div className="rounded-xl border border-white/10 bg-slate-900/40 p-4">
            <h3 className="text-sm font-semibold text-slate-300 mb-2">Splits</h3>
            <table className="w-full text-[11px] tabular-nums">
              <thead>
                <tr className="text-slate-500 text-left">
                  <th className="font-medium pb-1">Mile</th>
                  <th className="font-medium pb-1">Time</th>
                  <th className="font-medium pb-1">Pace</th>
                  <th className="font-medium pb-1">HR</th>
                  <th className="font-medium pb-1">Elev</th>
                </tr>
              </thead>
              <tbody className="text-slate-300">
                {run.splits.map((s) => (
                  <tr key={s.mile}>
                    <td className="py-0.5">{s.distance_mi < 0.98 ? `${s.mile} (${s.distance_mi} mi)` : s.mile}</td>
                    <td>{clock(s.seconds)}</td>
                    <td>{formatPace(s.pace_s_per_mi)}</td>
                    <td>{s.avg_hr ?? '–'}</td>
                    <td>{s.elevation_change_ft !== undefined ? `${s.elevation_change_ft > 0 ? '+' : ''}${s.elevation_change_ft} ft` : '–'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Time in heart-rate zones */}
        {zoneTotal > 0 && (
          <div className="rounded-xl border border-white/10 bg-slate-900/40 p-4">
            <h3 className="text-sm font-semibold text-slate-300 mb-2">Heart-rate zones</h3>
            <ul className="space-y-1.5">
              {run.hr_zones.map((z, i) => {
                const pct = Math.round((z.seconds / zoneTotal) * 100);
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
          </div>
        )}
      </div>
    </div>
  );
};
