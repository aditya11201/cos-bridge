import { execFile } from 'node:child_process';
import http from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.mjs';

// Parity with the CoS v2.1.61 read routes: /v1/log, /v1/agents, events kinds/before/after,
// inputs state/limit, and session live opt-out.

const script = path.resolve('bin/cos-bridge.mjs');
const sessionId = 'session-1234';
const ROUTES = ['/v1/health', '/v1/sessions/{id}', '/v1/sessions/{id}/events', '/v1/sessions/{id}/events/stream', '/v1/inputs', '/v1/agents', '/v1/log'];

function json(res, body, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

describe('CoS v2.1.61 read-route parity', () => {
  let directory;
  let server;
  let seen;
  let answer;

  beforeEach(async () => {
    directory = await makeTempDir('cos-bridge-parity-');
    await fs.mkdir(path.join(directory, 'control-api'));
    seen = [];
    answer = (_req, res) => json(res, {}, 404);
    server = http.createServer((req, res) => {
      if (req.headers.authorization !== 'Bearer fixture-token') return json(res, {}, 401);
      if (req.url === '/v1/health') return json(res, { protocol: 1, routes: ROUTES, actions: { enabled: false, routes: [] } });
      seen.push(req.url);
      answer(req, res);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    await fs.writeFile(path.join(directory, 'control-api/endpoint.json'), JSON.stringify({ protocol: 1, port: server.address().port, pid: process.pid, appVersion: '2.1.61' }));
    await fs.writeFile(path.join(directory, 'control-api/token'), 'fixture-token\n');
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(() => resolve()));
    await removeTempDir(directory);
  });

  async function run(command, request) {
    const args = [command, '--data-dir', directory];
    if (request !== undefined) {
      const file = path.join(directory, 'request.json');
      await fs.writeFile(file, JSON.stringify(request));
      args.push('--request-file', file);
    }
    const res = await new Promise(resolve => execFile(process.execPath, [script, ...args], { timeout: 10_000 }, (error, stdout) => resolve({ code: error ? 1 : 0, stdout })));
    return { code: res.code, rows: res.stdout.trim() ? res.stdout.trim().split('\n').map(line => JSON.parse(line)) : [] };
  }

  it('reads the activity log with limit, since, and level filters', async () => {
    answer = (_req, res) => json(res, { entries: [{ time: 5, level: 'warn', message: 'x' }], ringSize: 500 });
    const res = await run('log', { limit: 3, since: 5, level: ['warn', 'error'] });
    expect(res.code).toBe(0);
    expect(res.rows[0]).toEqual({ entries: [{ time: 5, level: 'warn', message: 'x' }], ringSize: 500 });
    expect(seen).toEqual(['/v1/log?limit=3&since=5&level=warn%2Cerror']);
    expect((await run('log')).code).toBe(0);
    expect(seen.at(-1)).toBe('/v1/log');
  });

  it('reads every worker family through swarm', async () => {
    answer = (_req, res) => json(res, { enabled: true, running: false, retainedHistory: false, agents: [] });
    const res = await run('swarm');
    expect(res.code).toBe(0);
    expect(res.rows[0]).toMatchObject({ enabled: true, agents: [] });
    expect(seen).toEqual(['/v1/agents']);
  });

  it('streams caller-chosen event kinds, including tool_call', async () => {
    answer = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('id: 2\nevent: event\ndata: {"seq":2,"kind":"tool_call"}\n\n');
    };
    const res = await run('updates', { sessionId, kinds: ['tool_call', 'assistant_message'], limit: 1 });
    expect(res.code).toBe(0);
    expect(res.rows[0]).toMatchObject({ event: { seq: 2, kind: 'tool_call' } });
    expect(seen[0]).toBe(`/v1/sessions/${sessionId}/events/stream?from=0&kinds=tool_call%2Cassistant_message`);
  });

  it('pages history backwards with before and forwards with after', async () => {
    answer = (_req, res) => json(res, { events: [{ seq: 9, position: 4, kind: 'user_message' }], nextFrom: 10 });
    const back = await run('updates', { sessionId, before: 50, limit: 10 });
    expect(back.code).toBe(0);
    expect(back.rows).toEqual([{ event: { seq: 9, position: 4, kind: 'user_message' }, nextFrom: 10 }, { end: 'page', nextFrom: 10 }]);
    const fwd = await run('updates', { sessionId, after: 4, kinds: ['note'] });
    expect(fwd.code).toBe(0);
    expect(seen).toEqual([
      `/v1/sessions/${sessionId}/events?before=50&limit=10&kinds=user_message%2Cassistant_message%2Cprogress%2Cagent_message%2Cturn_start%2Cturn_end%2Cchat_error`,
      `/v1/sessions/${sessionId}/events?after=4&limit=100&kinds=note`
    ]);
  });

  it('filters inputs by state and limit, and reads a session without live state', async () => {
    answer = (req, res) => json(res, req.url.startsWith('/v1/inputs') ? { inputs: [], total: 0 } : { session: { id: sessionId } });
    expect((await run('inputs', { state: ['failed', 'cancelled'], limit: 5 })).code).toBe(0);
    expect((await run('session', { sessionId, live: false })).rows[0]).toEqual({ session: { id: sessionId } });
    expect(seen).toEqual(['/v1/inputs?limit=5&state=failed%2Ccancelled', `/v1/sessions/${sessionId}`]);
  });

  it('rejects invalid parity parameters before contacting CoS', async () => {
    const errors = [
      await run('log', { level: ['debug'] }),
      await run('log', { limit: 501 }),
      await run('swarm', { ownerId: 'x' }),
      await run('updates', { sessionId, kinds: ['bogus'] }),
      await run('updates', { sessionId, kinds: [] }),
      await run('updates', { sessionId, before: 5, after: 2 }),
      await run('updates', { sessionId, from: 3, before: 5 }),
      await run('updates', { sessionId, before: 0 }),
      await run('inputs', { state: ['decision'] }),
      await run('inputs', { limit: 0 }),
      await run('session', { sessionId, live: 'no' })
    ].map(r => r.rows[0].error);
    expect(errors).toEqual(['invalid_kinds', 'invalid_number', 'invalid_request', 'invalid_kinds', 'invalid_kinds', 'invalid_cursor', 'invalid_cursor', 'invalid_number', 'invalid_kinds', 'invalid_number', 'invalid_request']);
    expect(seen).toEqual([]);
  });
});
