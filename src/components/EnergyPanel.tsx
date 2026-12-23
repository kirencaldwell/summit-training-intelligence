import React, { useMemo } from 'react';
import { Bar, BarChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Utensils } from 'lucide-react';
import type { Activity, AthleteProfile } from '../types';
import { missingForEnergy, recentEnergy, type Range } from '../lib/energy';

const kcal = (r: Range) => `${r.low.toLocaleString()}–${r.high.toLocaleString()}`;
const mid = (r: Range) => Math.round((r.low + r.high) / 2);

/** Estimated calories burned per day (a range), last 14 days, with today's breakdown. */
export const EnergyPanel: React.FC<{ profile: AthleteProfile; activities: Activity[]; onEditProfile: () => void }> = ({ profile, activities, onEditProfile }) => {
  const missing = missingForEnergy(profile);
  const days = useMemo(() => (missing.length ? [] : recentEnergy(profile, activities, 14)), [profile, activities, missing.length]);
  const today = days[days.length - 1];
  const week = days.slice(-7);
  const avg = week.length
    ? { low: Math.round(week.reduce((t, d) => t + d.total.low, 0) / week.length), high: Math.round(week.reduce((t, d) => t + d.total.high, 0) / week.length) }
    : undefined;

  return (
    <section className="glass-panel rounded-2xl border border-white/10 p-4 sm:p-5 space-y-3" aria-label="Daily calories burned">
      <div>
        <h2 className="text-base font-bold text-white flex items-center gap-2"><Utensils className="w-4 h-4 text-emerald-400" /> Calories burned (estimate)</h2>
        <p className="text-[11px] text-slate-400">A range: resting burn, everyday movement, and each activity above resting. For fuelling, not a target; your weight trend is the real measure.</p>
      </div>

      {missing.length > 0 ? (
        <p className="text-xs text-slate-300">
          Add your {missing.join(', ')} in{' '}
          <button type="button" onClick={onEditProfile} className="font-semibold text-cyan-300 underline underline-offset-2">Settings</button>{' '}
          to see this.
        </p>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2">
            {today && (
              <div className="rounded-xl border border-white/10 bg-slate-900/50 p-3">
                <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">Today so far</p>
                <p className="mt-1 text-lg font-extrabold text-white tabular-nums">{kcal(today.total)} <span className="text-xs font-semibold text-slate-400">kcal</span></p>
              </div>
            )}
            {avg && (
              <div className="rounded-xl border border-white/10 bg-slate-900/50 p-3">
                <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">Last 7 days, per day</p>
                <p className="mt-1 text-lg font-extrabold text-white tabular-nums">{kcal(avg)} <span className="text-xs font-semibold text-slate-400">kcal</span></p>
              </div>
            )}
          </div>

          {today && (
            <ul className="text-[11px] text-slate-300 space-y-0.5">
              <li>Resting: {kcal(today.resting)}</li>
              <li>Everyday movement and digestion: {kcal(today.everyday)}</li>
              {today.activities.map((a) => (
                <li key={a.id}>{a.title}: {kcal(a)} <span className="text-slate-500">({a.basis})</span></li>
              ))}
            </ul>
          )}

          <div className="h-36">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={days.map((d) => ({
                  label: new Date(`${d.date}T12:00:00`).toLocaleDateString([], { weekday: 'short', day: 'numeric' }),
                  range: [d.total.low, d.total.high],
                  text: `${kcal(d.total)} kcal (exercise ${kcal(d.exercise)})`,
                }))}
                margin={{ top: 4, right: 4, left: 0, bottom: 0 }}
              >
                <XAxis dataKey="label" tick={{ fontSize: 10, fill: '#94A3B8' }} interval="preserveStartEnd" tickLine={false} axisLine={false} />
                <YAxis tick={{ fontSize: 10, fill: '#94A3B8' }} tickLine={false} axisLine={false} width={36} domain={[(min: number) => Math.floor((min * 0.9) / 500) * 500, 'auto']} />
                <Tooltip
                  cursor={{ fill: 'rgba(255,255,255,0.05)' }}
                  contentStyle={{ backgroundColor: 'rgba(15,23,42,0.95)', borderColor: 'rgba(255,255,255,0.15)', borderRadius: '0.5rem', fontSize: '12px' }}
                  formatter={(_v, _n, item) => [(item?.payload as { text?: string })?.text ?? '', 'Burned']}
                />
                <Bar dataKey="range" fill="#34D399" radius={[3, 3, 3, 3]} isAnimationActive={false} />
              </BarChart>
            </ResponsiveContainer>
          </div>
          {today && <p className="text-[11px] text-slate-500">Midpoint today: about {mid(today.total).toLocaleString()} kcal. Weight used: {Math.round(profile.weight_kg / 0.45359237)} lb (update it in Settings).</p>}
        </>
      )}
    </section>
  );
};
