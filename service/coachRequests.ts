import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { REQUEST_PREFIX, type CoachRequest, type RequestKind } from '../src/lib/coachRequests';
import { dataService } from '../src/lib/supabase';
import { addDaysToDateOnly, getLocalDateString, getWeekStartDate } from '../src/lib/trainingSessions';
import { config } from './config';
import { notify, signIn } from './job';

/**
 * Runs the athlete's requests from the app: a headless Claude Code session with the Summit tools, limited to what the
 * request needs. Planning and easing sessions may write sessions; nothing here can change goals, the profile or
 * ratings. One request at a time, a few per hour.
 */
const TIMEOUT_MS = 8 * 60_000;
const STALE_RUNNING_MS = 15 * 60_000;
const MAX_PER_HOUR = 8;
const READ = ['get_training_summary', 'get_zones', 'get_week_budget', 'get_readiness', 'get_goal_progress', 'get_weekly_review', 'list_goals', 'list_sessions', 'list_activities', 'get_commute_stats', 'get_profile'];
const TOOLS: Record<RequestKind, string[]> = {
  plan_week: [...READ, 'create_session', 'update_session', 'delete_session'],
  adjust_today: [...READ, 'update_session'],
  review_week: READ,
};

const RULES = `You are the athlete's training coach, running unattended from a request in their app. The Summit tools are your only way to read and change the plan; the numbers they return (load budget, zones, readiness, weekly review) come from software: use them, never invent your own.
- Dates are Pacific. Today is ${'{today}'}.
- A zone name in a session must match get_zones: write the bpm and watts, e.g. "Zone 2, 142-157 bpm, 154-209 W". Size commutes from get_commute_stats. E-bike commutes get no heart-rate cap (they stay around 100-110 bpm anyway); road-bike commutes and easy rides get the Zone 2 cap from get_zones.
- Stay inside get_week_budget: total TSS in the range, no session over max_session_tss, no more hard days than max_hard_days. Never go above a week-over-week limit it reports.
- The weekly contract is each active goal's tracked metrics (from get_weekly_review, "contract"). Place the contract's sessions first (strength sessions on e-bike days, the quality bike session, the long Zone 2 ride when a weekend day allows), then commutes and easy rides to fill the load. If the time does not fit everything, drop the lowest priorities first and say what you dropped. A missed week is never made up by piling load onto the next one.
- Give every session you create a purpose (the purpose field), written exactly "<goal name>: <contract item name>" (names from get_weekly_review); a session that serves no contract item gets the goal and a plain reason.
- Strength goes on e-bike commute days, not road-commute days. Wednesday is usually a day off the commute, but follow the athlete's days.
- Knee: the athlete reports pain by exception; no report means no pain. Never rate, never invent a rating, and no hops or jump-turn drills before the knee gate in the goal notes.
- All goals are equally important; do not rank them. Not medical advice. If the athlete's notes mention illness or pain, ease the week and say so.
- You cannot change goals, the profile or ratings from here. If something there needs changing, say so in your reply for the athlete to decide.
- Reply in plain text, under 150 words, for the athlete to read in the app: what you did, the week's TSS against the budget, anything dropped and why. Use pounds and degrees F.`;

/** The week a review covers: on Sunday (the scheduled evening review) the week ending today, otherwise last week. */
export function reviewWeekStart(today: string): string {
  const monday = getWeekStartDate(today);
  return addDaysToDateOnly(monday, addDaysToDateOnly(monday, 6) === today ? 0 : -7);
}
const dayLine = (d: { date: string; available: boolean; max_minutes: number; note?: string }) =>
  `${d.date}: ${d.available ? `can train, up to ${d.max_minutes} min` : 'off'}${d.note ? ` (${d.note})` : ''}`;

function promptFor(r: CoachRequest, today: string): string {
  if (r.kind === 'plan_week') {
    const c = r.payload?.check_in;
    if (!c) throw new Error('The request has no check-in.');
    return `Plan the week starting ${c.week_start}. Availability:\n${c.days.map(dayLine).join('\n')}\nHow the athlete feels: ${c.feel}.\nNotes: ${c.notes || '(none)'}\n\n1. Read get_training_summary, get_zones, get_weekly_review (week_start ${addDaysToDateOnly(c.week_start, -7)}, the week before), get_commute_stats and list_sessions for that week.\n2. Call get_week_budget with week_start, feel, notes and days ({date: {available, max_minutes, note}}) exactly as given above.\n3. Replace the open (PROPOSED or ACCEPTED, never COMPLETED) sessions on days the athlete offered: update a matching one or delete it, then create_session (status ACCEPTED) for each session. Leave days marked off alone.\n4. Reply with the summary.`;
  }
  if (r.kind === 'adjust_today') {
    return `Adjust today (${today}). Read get_training_summary and get_readiness. If readiness is good, leave the sessions alone. If it says to ease (low, or the athlete's notes below mention illness or pain), shorten or soften today's open sessions with update_session, never add intensity or length. Athlete's note: ${r.payload?.notes || '(none)'}\nReply with what you changed or why you left it.`;
  }
  const ws = reviewWeekStart(today);
  return `Review the week of ${ws} to ${addDaysToDateOnly(ws, 6)}: call get_weekly_review with week_start ${ws}. Say what happened against the contract and the phase CTL path (compare like with like: the week's total TSS with planned_tss, the contract TSS, which leaves out e-bike rides, with planned_tss minus planned_ebike_tss; never call those differences a mismatch. A contract target dated after the week is a destination: say how far along the athlete is and whether it moved up, never call it missed), what is due soon, and whether next week should repeat, hold or adjust. You change nothing. Finish by asking for next week's availability: "Open the Coach tab and tap Plan a week."`;
}

function run(request: CoachRequest, today: string): Promise<string> {
  const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (!token) return Promise.reject(new Error('Claude Code is not signed in.'));
  if (!config.mcpToken) return Promise.reject(new Error('MCP_TOKEN is not set.'));
  const mcp = JSON.stringify({ mcpServers: { summit: { type: 'http', url: `http://127.0.0.1:${config.port}/mcp`, headers: { Authorization: `Bearer ${config.mcpToken}` } } } });
  const args = [
    '-p', '--output-format', 'json', ...(config.claudeModel ? ['--model', config.claudeModel] : []),
    '--system-prompt', RULES.replace('{today}', today), '--tools', '', '--strict-mcp-config', '--mcp-config', mcp,
    '--allowedTools', ...TOOLS[request.kind].map((t) => `mcp__summit__${t}`),
    '--setting-sources', '', '--disable-slash-commands', '--no-session-persistence',
  ];
  return new Promise((resolve, reject) => {
    const child = spawn('claude', args, {
      cwd: tmpdir(), timeout: TIMEOUT_MS,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TZ: process.env.TZ, CLAUDE_CODE_OAUTH_TOKEN: token, DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => reject(new Error(`Claude Code could not start: ${e.message}`)));
    child.on('close', (code, signal) => {
      let reply: { result?: unknown; is_error?: boolean } | undefined;
      try { reply = JSON.parse(out); } catch { /* described below */ }
      if (code === 0 && reply && !reply.is_error && typeof reply.result === 'string' && reply.result.trim()) return resolve(reply.result.trim());
      reject(new Error(signal ? 'It took too long.' : String(reply?.result || err || out || `exit code ${code}`).replace(/\s+/g, ' ').slice(0, 300)));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(promptFor(request, today));
  });
}

let busy = false;
const put = (r: CoachRequest) => dataService.putAthleteState(`${REQUEST_PREFIX}${r.id}`, r);

/** The Sunday evening review, queued once. The athlete gets a notification with the answer. */
async function scheduleReview(today: string): Promise<void> {
  const now = new Date();
  if (now.getDay() !== 0 || now.getHours() < 18) return;
  const made = await dataService.createAthleteState(`coach_scheduled:review:${today}`, { at: now.toISOString() });
  if (made !== 'created') return;
  const created_at = now.toISOString();
  const id = `${created_at}-sched`;
  await put({ id, kind: 'review_week', status: 'queued', source: 'schedule', created_at });
}

export async function processRequests(): Promise<void> {
  if (busy || !config.mcpToken) return;
  busy = true;
  try {
    await signIn();
    const today = getLocalDateString();
    await scheduleReview(today);
    const rows = (await dataService.getAthleteState(2)) ?? [];
    const all = rows.filter((r) => r.key.startsWith(REQUEST_PREFIX)).map((r) => r.value as CoachRequest);
    for (const r of all) {
      if (r.status === 'running' && Date.now() - Date.parse(r.started_at ?? r.created_at) > STALE_RUNNING_MS) {
        await put({ ...r, status: 'failed', error: 'Interrupted (the home service restarted). Ask again.', finished_at: new Date().toISOString() });
      }
    }
    const lastHour = all.filter((r) => r.started_at && Date.now() - Date.parse(r.started_at) < 3600_000).length;
    const next = all.filter((r) => r.status === 'queued').sort((a, b) => a.created_at.localeCompare(b.created_at))[0];
    if (!next || lastHour >= MAX_PER_HOUR) return;
    const started = { ...next, status: 'running' as const, started_at: new Date().toISOString() };
    await put(started);
    console.log(new Date().toISOString(), `Request ${next.kind} (${next.source}) started`);
    try {
      const result = await run(started, today);
      await put({ ...started, status: 'done', result, finished_at: new Date().toISOString() });
      console.log(new Date().toISOString(), `Request ${next.kind} done`);
      if (next.source === 'schedule') await notify({ title: 'Training: week review', message: result.slice(0, 600) }).catch((e) => console.warn('Review notification failed:', e.message));
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      await put({ ...started, status: 'failed', error, finished_at: new Date().toISOString() });
      console.error(new Date().toISOString(), `Request ${next.kind} failed:`, error);
    }
  } catch (err) {
    console.error(new Date().toISOString(), 'Request check failed:', err instanceof Error ? err.message : String(err));
  } finally {
    busy = false;
  }
}

