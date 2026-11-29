/**
 * The app's libraries call /api/coach and /api/coros. Here those calls go straight to the same handlers Vercel runs,
 * inside this process, so the prompts and the COROS code exist once. The model behind the coach is Claude Code.
 */
import coach, { setLocalModel } from '../api/coach';
import coros from '../api/coros';
import { claudeCode } from './claudeCode';

// This service never calls a model API: the coach's prompts go to Claude Code
setLocalModel(claudeCode);

const handlers: Record<string, (req: any, res: any) => unknown> = { '/api/coach': coach, '/api/coros': coros };
const realFetch = globalThis.fetch;

async function invoke(url: URL, init: RequestInit): Promise<Response> {
  const headers: Record<string, string> = {};
  new Headers(init.headers).forEach((v, k) => { headers[k] = v; });
  const req = {
    method: init.method ?? 'GET',
    headers,
    query: Object.fromEntries(url.searchParams),
    body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
  };
  return new Promise<Response>((resolve, reject) => {
    let status = 200;
    const sent: Record<string, string> = {};
    const done = (body: string, type: string) => resolve(new Response(body, { status, headers: { 'Content-Type': type, ...sent } }));
    const res = {
      status(code: number) { status = code; return res; },
      setHeader(name: string, value: string) { sent[name] = String(value); return res; },
      json(body: unknown) { done(JSON.stringify(body), 'application/json'); return res; },
      send(body: string) { done(String(body), 'text/plain'); return res; },
      redirect() { reject(new Error('The service cannot follow a redirect.')); return res; },
    };
    Promise.resolve(handlers[url.pathname](req, res)).catch(reject);
  });
}

globalThis.fetch = ((input: RequestInfo | URL, init: RequestInit = {}) => {
  if (typeof input === 'string' && input.startsWith('/api/')) {
    const url = new URL(input, 'http://service.local');
    if (handlers[url.pathname]) return invoke(url, init);
  }
  return realFetch(input, init);
}) as typeof fetch;
