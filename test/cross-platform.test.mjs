import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executeCommand } from '../src/commands.mjs';
import { detectWsl, resolveDataDir, toWindowsPath } from '../src/discovery.mjs';
import { createClient, directRequest, runWslInterop } from '../src/transport.mjs';
import { makeTempDir, removeTempDir } from './helpers.mjs';

const script = path.resolve('bin/cos-bridge.mjs');
const messageId = '11111111-1111-4111-8111-111111111111';
const sessionId = '22222222-2222-4222-8222-222222222222';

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

describe('discovery', () => {
  it('detects WSL only on linux with WSL indicators', () => {
    expect(detectWsl({ platform: 'win32', env: { WSL_DISTRO_NAME: 'Ubuntu' } })).toEqual({ isWsl: false, distro: null });
    expect(detectWsl({ platform: 'darwin', env: {} })).toEqual({ isWsl: false, distro: null });
    expect(detectWsl({ platform: 'linux', env: { WSL_DISTRO_NAME: 'Ubuntu' } })).toEqual({ isWsl: true, distro: 'Ubuntu' });
    expect(detectWsl({ platform: 'linux', env: {}, readProcVersion: () => 'Linux 6.6 microsoft-standard-WSL2' })).toEqual({ isWsl: true, distro: null });
    expect(detectWsl({ platform: 'linux', env: {}, readProcVersion: () => 'Linux 6.6 generic' })).toEqual({ isWsl: false, distro: null });
  });

  it('converts /mnt/<drive> paths to Windows paths', () => {
    expect(toWindowsPath('/mnt/c/Users/you/AppData/Roaming/chat-on-steroids')).toBe('C:\\Users\\you\\AppData\\Roaming\\chat-on-steroids');
    expect(toWindowsPath('/mnt/d')).toBe('D:\\');
    expect(toWindowsPath('/home/you/.config/chat-on-steroids')).toBeNull();
  });

  it('prefers flag and COS_DATA_DIR over OS defaults', async () => {
    const byFlag = await resolveDataDir({ flagDir: '/custom/flag', env: { COS_DATA_DIR: '/custom/env' }, platform: 'linux', exists: () => false });
    expect(byFlag).toMatchObject({ dir: '/custom/flag', source: 'flag' });
    const byEnv = await resolveDataDir({ env: { COS_DATA_DIR: '/custom/env' }, platform: 'linux', exists: () => false });
    expect(byEnv).toMatchObject({ dir: '/custom/env', source: 'env' });
  });

  it('resolves native OS paths for Windows, macOS, and Linux', async () => {
    const win = await resolveDataDir({ platform: 'win32', env: { APPDATA: 'C:\\Users\\you\\AppData\\Roaming' }, exists: () => false });
    expect(win.dir).toBe(path.join('C:\\Users\\you\\AppData\\Roaming', 'chat-on-steroids'));
    await expect(resolveDataDir({ platform: 'win32', env: {}, exists: () => false })).rejects.toThrow('data_dir_required');

    const mac = await resolveDataDir({ platform: 'darwin', env: {}, homedir: '/Users/you', exists: () => false });
    expect(mac.dir).toBe('/Users/you/Library/Application Support/chat-on-steroids');

    const lin = await resolveDataDir({ platform: 'linux', env: { XDG_CONFIG_HOME: '/home/you/.xdg' }, homedir: '/home/you', readProcVersion: () => 'generic', exists: () => false });
    expect(lin.dir).toBe('/home/you/.xdg/chat-on-steroids');
  });

  it('auto-detects Windows userData from WSL2 via interop and falls back to /mnt/c scan', async () => {
    const interopPath = '/mnt/c/Users/Alice/AppData/Roaming/chat-on-steroids';
    const viaInterop = await resolveDataDir({
      platform: 'linux',
      env: { WSL_DISTRO_NAME: 'Ubuntu' },
      homedir: '/home/alice',
      readAppDataWin: async () => 'C:\\Users\\Alice\\AppData\\Roaming',
      wslpath: async () => '/mnt/c/Users/Alice/AppData/Roaming',
      exists: target => target === path.join(interopPath, 'control-api/endpoint.json')
    });
    expect(viaInterop).toMatchObject({ dir: interopPath, source: 'wsl-interop' });

    const scanDir = '/mnt/c/Users/Bob/AppData/Roaming/chat-on-steroids';
    const viaScan = await resolveDataDir({
      platform: 'linux',
      env: { WSL_DISTRO_NAME: 'Ubuntu' },
      homedir: '/home/bob',
      readAppDataWin: async () => { throw new Error('interop disabled'); },
      listDir: () => [
        { name: 'Public', isDirectory: () => true },
        { name: 'Default', isDirectory: () => true },
        { name: 'Alice', isDirectory: () => true },
        { name: 'Bob', isDirectory: () => true }
      ],
      exists: target =>
        target === '/mnt/c/Users/Alice/AppData/Roaming/chat-on-steroids' ||
        target === path.join(scanDir, 'control-api/endpoint.json')
    });
    expect(viaScan).toMatchObject({ dir: scanDir, source: 'wsl-scan' });
  });
});

describe('WSL2 NAT interop transport', () => {
  it('falls back to interop on connection_refused in WSL2 and pages updates without SSE', async () => {
    const calls = [];
    const client = createClient({
      dataDir: '/mnt/c/Users/Alice/AppData/Roaming/chat-on-steroids',
      isWsl: true,
      allowWslFallback: true,
      readCredentials: async () => ({ port: 4567, token: 'secret-token' }),
      directRequestFn: async () => { throw new Error('connection_refused'); },
      interopRequestFn: async req => {
        calls.push(req);
        if (req.route === '/v1/health') return { protocol: 1, routes: ['/v1/sessions/{id}/events/stream', '/v1/sessions/{id}/events'] };
        if (req.route.includes('/events?')) return { events: [{ seq: 3, kind: 'assistant_message' }], nextFrom: 4 };
        return { ok: true };
      }
    });
    const rows = [];
    await executeCommand({
      command: 'updates',
      input: { sessionId, from: 3 },
      dataDirFlag: '/mnt/c/Users/Alice/AppData/Roaming/chat-on-steroids',
      emit: row => rows.push(row),
      resolveDataDirFn: async () => ({ dir: '/mnt/c/Users/Alice/AppData/Roaming/chat-on-steroids', source: 'wsl-interop', wsl: { isWsl: true, distro: 'Ubuntu' } }),
      createClientFn: () => client
    });
    expect(client.transport).toBe('wsl-interop');
    expect(calls[0].winDataDir).toBe('C:\\Users\\Alice\\AppData\\Roaming\\chat-on-steroids');
    expect(calls.length).toBe(2);
    expect(rows).toEqual([{ event: { seq: 3, kind: 'assistant_message' }, nextFrom: 4 }, { end: 'page', nextFrom: 4 }]);
  });

  it('does not fall back when disabled or on non-Windows paths', async () => {
    let called = false;
    const client = createClient({
      dataDir: '/mnt/c/Users/Alice/AppData/Roaming/chat-on-steroids',
      isWsl: true,
      allowWslFallback: false,
      readCredentials: async () => ({ port: 4567, token: 'secret-token' }),
      directRequestFn: async () => { throw new Error('connection_refused'); },
      interopRequestFn: async () => { called = true; return {}; }
    });
    await expect(client.request('/v1/health')).rejects.toThrow('connection_refused');
    expect(called).toBe(false);
  });

  it('reports connection_refused against a real closed loopback port', async () => {
    const probe = http.createServer();
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise(resolve => probe.close(resolve));
    await expect(directRequest({ port, token: 'fixture-token' }, '/v1/health', undefined, { timeoutMs: 2_000 }))
      .rejects.toThrow('connection_refused');
  });

  it('preserves connection_refused when WSL interop binary is unavailable so doctor hints fire', async () => {
    const client = createClient({
      dataDir: '/mnt/c/Users/Alice/AppData/Roaming/chat-on-steroids',
      isWsl: true,
      allowWslFallback: true,
      readCredentials: async () => ({ port: 4567, token: 'secret-token' }),
      directRequestFn: async () => { throw new Error('connection_refused'); },
      interopRequestFn: async () => { throw new Error('wsl_interop_unavailable'); }
    });
    await expect(client.request('/v1/health')).rejects.toThrow('connection_refused');
  });

  it('never passes credentials through argv/stdin, disables redirects, and sanitizes interop server errors', async () => {
    let capturedArgs;
    let capturedStdin = '';
    const spawnFn = (_cmd, args) => {
      capturedArgs = args;
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stdin = new PassThrough();
      child.kill = () => {};
      child.stdin.on('data', chunk => { capturedStdin += chunk.toString(); });
      child.stdin.on('end', () => {
        child.stdout.end(JSON.stringify({ ok: true, status: 403, raw: JSON.stringify({ error: 'actions_disabled', detail: 'private' }) }));
        child.emit('close', 0);
      });
      return child;
    };
    await expect(runWslInterop({ winDataDir: 'C:\\Users\\you\\AppData\\Roaming\\chat-on-steroids', route: '/v1/inputs', body: { id: messageId }, spawnFn }))
      .rejects.toThrow('actions_disabled');
    expect(capturedArgs.join(' ')).not.toContain('token_value');
    expect(capturedArgs.join(' ')).toContain('$req.AllowAutoRedirect = $false');
    expect(capturedStdin).not.toContain('Authorization');
    await expect(runWslInterop({ winDataDir: 'C:\\x', route: '/evil', spawnFn })).rejects.toThrow('invalid_request');
  });
});

describe('new CLI commands', () => {
  let directory;
  let server;
  let routes;
  let actionRoutes;
  let answer;

  beforeEach(async () => {
    directory = await makeTempDir('cos-bridge-ext-');
    await fs.mkdir(path.join(directory, 'control-api'));
    routes = ['/v1/health', '/v1/models', '/v1/workers/{ownerId}', '/v1/sessions/{id}/events/stream'];
    actionRoutes = ['POST /v1/inputs', 'POST /v1/inputs/{id}/cancel', 'POST /v1/sessions/{id}/stop'];
    answer = (_req, res) => json(res, {}, 404);
    server = http.createServer(async (req, res) => {
      if (req.headers.authorization !== 'Bearer fixture-token') { json(res, {}, 401); return; }
      if (req.url === '/v1/health') {
        json(res, { protocol: 1, appVersion: '2.1.61', actions: { enabled: true, routes: actionRoutes }, routes });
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
    await fs.writeFile(path.join(directory, 'config.json'), JSON.stringify({
      controlApi: { enabled: true, allowActions: true },
      multiAgent: { enabled: true, maxWorkers: 2 },
      tunnel: { apiKey: 'must-never-appear' }
    }));
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(() => resolve()));
    await removeTempDir(directory);
  });

  async function run(command, request, extraEnv = {}) {
    const args = [command, '--data-dir', directory];
    if (request !== undefined) {
      const file = path.join(directory, 'request.json');
      await fs.writeFile(file, JSON.stringify(request));
      args.push('--request-file', file);
    }
    const res = await runCli(args, extraEnv);
    return { code: res.code, rows: res.stdout.trim() ? res.stdout.trim().split('\n').map(line => JSON.parse(line)) : [] };
  }

  it('prints help and version cleanly', async () => {
    const help = await runCli(['--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('COS_DATA_DIR');
    const ver = await runCli(['--version']);
    expect(ver.code).toBe(0);
    expect(JSON.parse(ver.stdout)).toEqual({ name: 'cos-bridge', version: '0.2.0' });
  });

  it('reads /v1/models and refuses when unadvertised', async () => {
    answer = (req, res) => {
      if (req.url === '/v1/models') json(res, { state: 'ready', observedAt: 1, models: [{ id: 'gpt-5', label: 'GPT-5', efforts: ['low', 'high'] }] });
      else json(res, {}, 404);
    };
    expect((await run('models')).rows[0].models[0].id).toBe('gpt-5');

    routes = ['/v1/health'];
    expect((await run('models')).rows[0].error).toBe('models_unavailable');
  });

  it('forwards model and reasoningEffort together on send and rejects partial/invalid values', async () => {
    let saved;
    answer = (req, res, body) => {
      if (req.method === 'POST' && req.url === '/v1/inputs') { saved = body; json(res, { input: { ...body, delivery: 'pending' }, replayed: false }, 202); }
      else json(res, {}, 404);
    };
    const ok = await run('send', { id: messageId, text: 'Research.', model: 'gpt-5', reasoningEffort: 'high' });
    expect(ok.code).toBe(0);
    expect(saved).toMatchObject({ model: 'gpt-5', reasoningEffort: 'high' });

    expect((await run('send', { id: messageId, text: 'Hi', model: 'gpt-5' })).rows[0].error).toBe('model_effort_together');
    expect((await run('send', { id: messageId, text: 'Hi', reasoningEffort: 'high' })).rows[0].error).toBe('model_effort_together');
    expect((await run('send', { id: messageId, text: 'Hi', model: 'gpt-5', reasoningEffort: 'bogus' })).rows[0].error).toBe('invalid_effort');
    expect((await run('send', { id: messageId, text: 'Hi', model: '   ', reasoningEffort: 'high' })).rows[0].error).toBe('invalid_model');
  });

  it('calls cancel and stop routes and honors advertised action routes', async () => {
    let received;
    answer = (req, res, body) => {
      received = { method: req.method, url: req.url, body };
      if (req.url === `/v1/inputs/${messageId}/cancel`) json(res, { input: { id: messageId, delivery: 'unconfirmed' }, cancelled: false, dismissed: true });
      else if (req.url === `/v1/sessions/${sessionId}/stop`) json(res, { live: { stopPending: true } }, 202);
      else json(res, {}, 404);
    };
    const cancel = await run('cancel', { id: messageId, dismissUnconfirmed: true });
    expect(cancel.code).toBe(0);
    expect(received).toEqual({ method: 'POST', url: `/v1/inputs/${messageId}/cancel`, body: { dismissUnconfirmed: true } });

    const stop = await run('stop', { sessionId, turnId: 'turn-42' });
    expect(stop.code).toBe(0);
    expect(received).toEqual({ method: 'POST', url: `/v1/sessions/${sessionId}/stop`, body: { turnId: 'turn-42' } });
    expect((await run('stop', { sessionId, turnId: '' })).rows[0].error).toBe('invalid_turn_id');
    expect((await run('stop', { sessionId, turnId: '   ' })).rows[0].error).toBe('invalid_turn_id');

    actionRoutes = ['POST /v1/inputs'];
    expect((await run('cancel', { id: messageId })).rows[0].error).toBe('cancel_unavailable');
    expect((await run('stop', { sessionId, turnId: 'turn-42' })).rows[0].error).toBe('stop_unavailable');
  });

  it('runs doctor without leaking tokens or non-allowlisted config secrets and accepts COS_DATA_DIR', async () => {
    const res = await runCli(['doctor'], { COS_DATA_DIR: directory });
    expect(res.code).toBe(0);
    const report = JSON.parse(res.stdout);
    expect(report).toMatchObject({
      ok: true,
      dataDirSource: 'env',
      config: { controlApi: { enabled: true, allowActions: true }, multiAgent: { enabled: true, maxWorkers: 2 } },
      connection: { reachable: true, transport: 'direct' },
      health: { protocol: 1, appVersion: '2.1.61', actionsEnabled: true }
    });
    expect(res.stdout).not.toContain('fixture-token');
    expect(res.stdout).not.toContain('must-never-appear');

    await fs.rm(path.join(directory, 'control-api/endpoint.json'));
    await fs.writeFile(path.join(directory, 'config.json'), JSON.stringify({ controlApi: { enabled: false, allowActions: false }, multiAgent: { enabled: true, maxWorkers: 2 } }));
    const off = await run('doctor');
    expect(off.code).toBe(0);
    expect(off.rows[0].ok).toBe(false);
    expect(off.rows[0].hints.join(' ')).toContain('Enable Local control API');
  });

  it('rejects an empty --data-dir flag instead of silently falling back to COS_DATA_DIR', async () => {
    const res = await runCli(['doctor', '--data-dir', ''], { COS_DATA_DIR: directory });
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout)).toMatchObject({ error: 'data_dir_required' });
  });
});
