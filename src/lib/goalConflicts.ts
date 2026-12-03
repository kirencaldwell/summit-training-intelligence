import type { Goal, PMCDayPoint } from '../types';
import { goalProgress } from './trainingLog';
import { getLocalDateString } from './trainingSessions';

export interface GoalConflict { kind: 'several_a_goals' | 'possible_duplicate' | 'overdue' | 'targets_disagree' | 'same_dates'; goals: string[]; text: string }

const words = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !['the', 'and', 'macro', 'plan', 'combined'].includes(w)));
const similar = (a: string, b: string) => {
  const x = words(a); const y = words(b);
  if (!x.size || !y.size) return false;
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared / Math.min(x.size, y.size) >= 0.6;
};

/**
 * Things in the athlete's goal list that probably need a decision: more than one top goal, goals that look like the same
 * one, a date that has passed, or two goals whose fitness targets for the same day disagree. Software only flags; the
 * athlete decides what to merge, drop or postpone.
 */
export function goalConflicts(goals: Goal[], pmc: PMCDayPoint[] = [], today = getLocalDateString()): GoalConflict[] {
  const active = goals.filter((g) => g.status === 'ACTIVE' || g.status === undefined);
  const out: GoalConflict[] = [];

  const top = active.filter((g) => g.priority === 'A_RACE');
  if (top.length > 1) out.push({ kind: 'several_a_goals', goals: top.map((g) => g.name), text: `${top.length} goals are marked A priority (${top.map((g) => g.name).join('; ')}). Only one can lead training.` });

  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const a = active[i]; const b = active[j];
      if (similar(a.name, b.name)) out.push({ kind: 'possible_duplicate', goals: [a.name, b.name], text: `"${a.name}" and "${b.name}" look like the same goal.` });
      else if (a.target_date && a.target_date === b.target_date && a.priority === b.priority && a.priority !== 'TRAINING_MILESTONE') {
        out.push({ kind: 'same_dates', goals: [a.name, b.name], text: `"${a.name}" and "${b.name}" are both ${a.priority === 'A_RACE' ? 'A' : 'B'} goals on ${a.target_date}.` });
      }
    }
  }

  for (const g of active) {
    if (g.target_date && g.target_date < today) out.push({ kind: 'overdue', goals: [g.name], text: `"${g.name}" has a date (${g.target_date}) that has passed and is still active.` });
  }

  // Two plans asking for different fitness on the same day
  const expected = active.map((g) => ({ g, p: goalProgress(g, pmc, today) })).filter((x) => x.p.expectedCtl !== undefined);
  for (let i = 0; i < expected.length; i++) {
    for (let j = i + 1; j < expected.length; j++) {
      const gap = Math.abs((expected[i].p.expectedCtl as number) - (expected[j].p.expectedCtl as number));
      if (gap >= 10) out.push({ kind: 'targets_disagree', goals: [expected[i].g.name, expected[j].g.name], text: `Today "${expected[i].g.name}" expects CTL ${Math.round(expected[i].p.expectedCtl as number)} but "${expected[j].g.name}" expects ${Math.round(expected[j].p.expectedCtl as number)}.` });
    }
  }
  return out;
}
