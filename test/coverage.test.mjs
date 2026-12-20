import { execFile } from 'node:child_process';
import http from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.mjs';

const script = path.resolve('bin/cos-bridge.mjs');
const ownerId = '11111111-1111-4111-8111-111111111111';
const runId = '22222222-2222-4222-8222-222222222222';
const messageId = '33333333-3333-4333-8333-333333333333';

function json(res, body, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function runCli(args, env = {}) {
  return new Promise(resolve => {
    execFile(process.execPath, [script, ...args], { timeout: 10_000, env: { ...process.env, ...env } }, (error, stdout, stderr) => {
      resolve({ code: error ? Number(error.code) || 1 : 0, stdout, stderr });
    });
  });
}

describe('CLI coverage for worker broker, meta flags, and edge cases', () => {
  let directory;
  let server;
  let answer;

  beforeEach(async () => {
    directory = await makeTempDir('cos-bridge-cov-');
    await fs.mkdir(path.join(directory, 'control-api'));
    answer = (_req, res) => json(res, {}, 404);
    server = http.createServer(async (req, res) => {
      if (req.headers.authorization !== 'Bearer fixture-token') { json(res, {}, 401); return; }
      if (req.url === '/v1/health') {
        json(res, {
          protocol: 1,
          appVersion: '2.1.61',
          routes: ['/v1/health', '/v1/status', '/v1/models', '/v1/sessions', '/v1/sessions/{id}', '/v1/sessions/{id}/events', '/v1/sessions/{id}/events/stream', '/v1/inputs', '/v1/workers/{ownerId}', '/v1/workers/{ownerId}/reports'],
          actions: { enabled: true, routes: ['POST /v1/inputs', 'POST /v1/inputs/{id}/cancel', 'POST /v1/workers/{ownerId}/spawn', 'POST /v1/workers/{ownerId}/message', 'POST /v1/workers/{ownerId}/ack', 'POST /v1/sessions/{id}/stop'] }
        });
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      answer(req, res, body ? JSON.parse(body) : null);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    await fs.writeFile(path.join(directory, 'control-api/endpoint.json'), JSON.stringify({ protocol: 1, port: address.port, pid: process.pid, appVersion: '2.1.61' }));
    await fs.writeFile(path.join(directory, 'control-api/token'), 'fixture-token\n');
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(() => resolve()));
    await removeTempDir(directory);
  });

  async function run(command, request, extraArgs = []) {
    const args = [command, '--data-dir', directory, ...extraArgs];
    if (request !== undefined) {
      const file = path.join(directory, 'request.json');
      await fs.writeFile(file, JSON.stringify(request));
      args.push('--request-file', file);
    }
    const res = await runCli(args);
    return { code: res.code, rows: res.stdout.trim() ? res.stdout.trim().split('\n').map(line => JSON.parse(line)) : [] };
  }

  it('handles help subcommand, short flags, unknown commands, and unknown flags', async () => {
    const helpCmd = await runCli(['help']);
    expect(helpCmd.code).toBe(0);
    expect(helpCmd.stdout).toContain('Usage: cos-bridge');

    const helpShort = await runCli(['-h']);
    expect(helpShort.code).toBe(0);
    expect(helpShort.stdout).toContain('Commands:');

    const verShort = await runCli(['-v']);
    expect(verShort.code).toBe(0);
    expect(JSON.parse(verShort.stdout)).toEqual({ name: 'cos-bridge', version: '0.2.0' });

    const unknownCmd = await runCli(['does-not-exist']);
    expect(unknownCmd.code).toBe(1);
    expect(JSON.parse(unknownCmd.stdout)).toEqual({ error: 'unknown_command' });

    const unknownFlag = await runCli(['health', '--bogus']);
    expect(unknownFlag.code).toBe(1);
    expect(JSON.parse(unknownFlag.stdout)).toEqual({ error: 'bridge_error' });
  });

  it('sends worker follow-up messages, reads unread reports, and acknowledges exact report ids', async () => {
    const seen = [];
    answer = (req, res, body) => {
      seen.push({ method: req.method, url: req.url, body });
      if (req.url === `/v1/workers/${ownerId}/message` && req.method === 'POST') {
        json(res, { runId, queued: [{ id: 'msg-1', to: 'worker-1' }], waking: ['worker-1'] }, 202);
      } else if (req.url === `/v1/workers/${ownerId}/reports?runId=${runId}` && req.method === 'GET') {
        json(res, { messages: [{ id: 'rep-1', runId, from: 'worker-1', time: 1, text: 'Report body.' }] });
      } else if (req.url === `/v1/workers/${ownerId}/ack` && req.method === 'POST') {
        json(res, { acknowledged: ['rep-1'] });
      } else json(res, {}, 404);
    };

    const msgRes = await run('message', { ownerId, runId, messages: [{ to: 'worker-1', text: 'Continue.', label: 'Follow-up' }] });
    expect(msgRes.code).toBe(0);
    expect(msgRes.rows[0]).toMatchObject({ runId, waking: ['worker-1'] });

    const repRes = await run('reports', { ownerId, runId });
    expect(repRes.code).toBe(0);
    expect(repRes.rows[0]).toEqual({ messages: [{ id: 'rep-1', runId, from: 'worker-1', time: 1, text: 'Report body.' }] });

    const ackRes = await run('ack', { ownerId, runId, messageIds: ['rep-1'] });
    expect(ackRes.code).toBe(0);
    expect(ackRes.rows[0]).toEqual({ acknowledged: ['rep-1'] });

    expect(seen.map(s => `${s.method} ${s.url}`)).toEqual([
      `POST /v1/workers/${ownerId}/message`,
      `GET /v1/workers/${ownerId}/reports?runId=${runId}`,
      `POST /v1/workers/${ownerId}/ack`
    ]);
  });

  it('rejects invalid worker message, ack, session limit, and cancel payloads before contacting CoS', async () => {
    let contacted = false;
    answer = (_req, res) => { contacted = true; json(res, {}); };

    expect((await run('message', { ownerId, messages: [{ to: 'worker-0', text: 'Bad worker id.' }] })).rows[0].error).toBe('invalid_id');
    expect((await run('message', { ownerId, messages: [] })).rows[0].error).toBe('invalid_messages');
    expect((await run('ack', { ownerId, messageIds: [] })).rows[0].error).toBe('invalid_messages');
    expect((await run('ack', { ownerId, messageIds: ['bad/id'] })).rows[0].error).toBe('invalid_id');
    expect((await run('sessions', { limit: 51 })).rows[0].error).toBe('invalid_number');
    expect((await run('cancel', { id: messageId, dismissUnconfirmed: 'yes' })).rows[0].error).toBe('invalid_request');
    expect(contacted).toBe(false);
  });

  it('returns null with missing hint when inputs lookup does not find an id', async () => {
    answer = (req, res) => {
      if (req.url === '/v1/inputs?limit=500') json(res, { inputs: [], total: 0 });
      else json(res, {}, 404);
    };
    const res = await run('inputs', { id: messageId });
    expect(res.code).toBe(0);
    expect(res.rows[0].input).toBeNull();
    expect(res.rows[0].missing).toContain('limited history');
  });

  it('accepts --no-wsl-fallback flag and sends plain cancel without dismissUnconfirmed', async () => {
    let captured;
    answer = (req, res, body) => {
      captured = { method: req.method, url: req.url, body };
      json(res, { input: { id: messageId, delivery: 'not_sent' }, cancelled: true });
    };
    const res = await run('cancel', { id: messageId }, ['--no-wsl-fallback']);
    expect(res.code).toBe(0);
    expect(captured).toEqual({ method: 'POST', url: `/v1/inputs/${messageId}/cancel`, body: {} });
  });
});
