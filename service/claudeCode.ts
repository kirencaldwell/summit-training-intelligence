import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import type { LocalModel } from '../api/coach';

const TIMEOUT_MS = 140_000;

/**
 * Answers the coach's prompts with Claude Code on the athlete's subscription, instead of the Anthropic API. It gets no
 * tools and none of this service's secrets: only the prompt goes in and only text comes out.
 */
export const claudeCode: LocalModel = ({ system, user, model, effort }) => new Promise((resolve, reject) => {
  const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (!token) return reject(new Error('Claude Code is not signed in: set CLAUDE_CODE_OAUTH_TOKEN (run `claude setup-token`).'));
  const child = spawn('claude', [
    '-p', '--output-format', 'json', '--model', model, '--effort', effort, '--system-prompt', system,
    '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--disable-slash-commands', '--no-session-persistence',
  ], {
    cwd: tmpdir(),
    // Nothing else from the environment: an API key here would be billed instead of the subscription
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TZ: process.env.TZ, CLAUDE_CODE_OAUTH_TOKEN: token, DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
    timeout: TIMEOUT_MS,
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  child.on('error', (e) => reject(new Error(`Claude Code could not start: ${e.message}`)));
  child.on('close', (code, signal) => {
    let reply: { result?: unknown; is_error?: boolean; usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number } } | undefined;
    try { reply = JSON.parse(out); } catch { /* described below */ }
    if (code === 0 && reply && !reply.is_error && typeof reply.result === 'string') {
      return resolve({
        text: reply.result.trim(),
        model,
        tokens: { input: reply.usage?.input_tokens, output: reply.usage?.output_tokens, cacheRead: reply.usage?.cache_read_input_tokens },
      });
    }
    const why = signal ? 'it took too long' : String(reply?.result || err || out || `exit code ${code}`).replace(/\s+/g, ' ').slice(0, 200);
    reject(new Error(`Claude Code failed: ${why}`));
  });
  // A process that exits early closes its input: the close handler reports why
  child.stdin.on('error', () => {});
  child.stdin.end(user);
});
