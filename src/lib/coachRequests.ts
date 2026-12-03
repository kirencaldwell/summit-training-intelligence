import { dataService } from './supabase';
import type { CheckIn } from './weekBudget';

/**
 * Requests to the coach. The app writes one into the account (athlete_state, one key per request); the home service
 * picks them up, runs a Claude Code session with the Summit tools, and writes the answer back. The app only queues
 * and shows: there is no model in it.
 */
export type RequestKind = 'plan_week' | 'adjust_today' | 'review_week';
export type RequestStatus = 'queued' | 'running' | 'done' | 'failed';

export interface CoachRequest {
  id: string;
  kind: RequestKind;
  status: RequestStatus;
  source: 'app' | 'schedule';
  created_at: string;
  started_at?: string;
  finished_at?: string;
  payload?: { check_in?: CheckIn; notes?: string };
  result?: string;
  error?: string;
}

export const REQUEST_PREFIX = 'coach_request:';
export const KIND_LABEL: Record<RequestKind, string> = { plan_week: 'Plan a week', adjust_today: 'Adjust today', review_week: 'Review last week' };

export async function queueRequest(kind: RequestKind, payload?: CoachRequest['payload']): Promise<CoachRequest> {
  const created_at = new Date().toISOString();
  const id = `${created_at}-${Math.random().toString(36).slice(2, 7)}`;
  const request: CoachRequest = { id, kind, status: 'queued', source: 'app', created_at, ...(payload ? { payload } : {}) };
  const saved = await dataService.putAthleteState(`${REQUEST_PREFIX}${id}`, request);
  if (!saved) throw new Error('There is no shared account to queue a request on (is the athlete_state table in place?).');
  return request;
}

/** Newest first. */
export async function listRequests(days = 3): Promise<CoachRequest[]> {
  const rows = (await dataService.getAthleteState(days)) ?? [];
  return rows.filter((r) => r.key.startsWith(REQUEST_PREFIX)).map((r) => r.value as CoachRequest).sort((a, b) => b.created_at.localeCompare(a.created_at));
}
