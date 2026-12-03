import './shims';
import './apiBridge';
import { createServer } from 'node:http';
import { config } from './config';
import { notify, preview, signIn, status, tick } from './job';
import { trainingSummary } from './summary';
import { mcpRequest } from './mcp';
import { processRequests } from './coachRequests';
import { REQUEST_PREFIX } from '../src/lib/coachRequests';
import { dataService } from '../src/lib/supabase';

/**
 * The home service: the morning check on a schedule, with a notification through Home Assistant.
 *   GET  /health       what happened last
 *   GET  /summary      read-only training summary for the personal coach
 *   POST /run          try now (still once a day)
 *   POST /test-notify  send a test notification
 *   POST /preview      send today's notification as it would read now; changes nothing
 *   POST /request/<plan_week|adjust_today|review_week>  queue a request for the coach now (plan_week needs the app's check-in form)
 *   POST /mcp          the coach's tools for Claude Code (MCP over HTTP); needs the MCP_TOKEN bearer token
 * It has no sign-in: publish the port to this machine only (see docker-compose.yml).
 */
createServer((req, res) => {
  const send = (code: number, body: unknown) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  // A web page elsewhere must not be able to trigger anything through a browser on this machine
  if (req.method === 'POST' && req.headers.origin) return send(403, { error: 'Not allowed from a browser.' });
  if (req.url === '/mcp') return void mcpRequest(req as never, send, config.mcpToken).catch((err) => send(500, { error: err.message }));
  if (req.method === 'GET' && req.url === '/health') return send(200, { ok: !status.lastError, dryRun: config.dryRun, ...status });
  if (req.method === 'GET' && req.url === '/summary') return void signIn().then(trainingSummary).then((s) => send(200, s), (err) => send(502, { error: err.message }));
  if (req.method === 'POST' && req.url === '/run') return void tick(true).then(() => send(200, status));
  if (req.method === 'POST' && req.url === '/test-notify') {
    return void notify({ title: 'Training: test', message: 'The home service can reach your phone.' })
      .then(() => send(200, { sent: true }), (err) => send(502, { error: err.message }));
  }
  if (req.method === 'POST' && req.url === '/preview') return void preview().then((note) => send(200, note), (err) => send(502, { error: err.message }));
  const m = req.method === 'POST' && /^\/request\/(adjust_today|review_week)$/.exec(req.url ?? '');
  if (m) {
    const created_at = new Date().toISOString();
    return void signIn().then(() => dataService.putAthleteState(`${REQUEST_PREFIX}${created_at}-cli`, { id: `${created_at}-cli`, kind: m[1], status: 'queued', source: 'app', created_at })).then(() => send(200, { queued: m[1] }), (err) => send(502, { error: err.message }));
  }
  return send(404, { error: 'Not found.' });
}).listen(config.port, () => {
  console.log(`Home service on port ${config.port}${config.dryRun ? ' (dry run)' : ''}; local time ${new Date().toString()}`);
});

setInterval(() => void tick(), 60_000);
setInterval(() => void processRequests(), 20_000);
void tick();
process.on('SIGTERM', () => process.exit(0));
