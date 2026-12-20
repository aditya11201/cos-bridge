import { spawn } from 'node:child_process';
import http from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import { credentials, toWindowsPath } from './discovery.mjs';

const MAX_BYTES = 2 * 1024 * 1024;
const ERROR_CODE_RE = /^[a-z_]{1,80}$/;

function isRefused(error) {
  if (!error) return false;
  if (error.code === 'ECONNREFUSED') return true;
  if (Array.isArray(error.errors)) return error.errors.some(item => item?.code === 'ECONNREFUSED');
  return false;
}

function sanitizeServerError(value, statusCode) {
  return typeof value?.error === 'string' && ERROR_CODE_RE.test(value.error) ? value.error : 'http_' + statusCode;
}

export function directRequest(connection, route, body, { timeoutMs = 25_000 } = {}) {
  return new Promise((resolve, reject) => {
    const encoded = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1',
      port: connection.port,
      path: route,
      method: encoded === null ? 'GET' : 'POST',
      headers: {
        authorization: 'Bearer ' + connection.token,
        ...(encoded === null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(encoded) })
      }
    }, res => {
      let size = 0;
      const chunks = [];
      res.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_BYTES) req.destroy(new Error('response_too_large'));
        else chunks.push(chunk);
      });
      res.on('error', () => reject(new Error('connection_lost')));
      res.on('end', () => {
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(sanitizeServerError(value, res.statusCode)));
          } else {
            resolve(value);
          }
        } catch {
          reject(new Error('invalid_response'));
        }
      });
    });
    const timer = setTimeout(() => req.destroy(new Error('request_timeout')), timeoutMs);
    req.on('close', () => clearTimeout(timer));
    req.on('error', error => {
      if (error.message === 'response_too_large' || error.message === 'request_timeout') reject(new Error(error.message));
      else if (isRefused(error)) reject(new Error('connection_refused'));
      else reject(new Error('connection_lost'));
    });
    req.end(encoded);
  });
}

// Reads endpoint.json and token directly inside Windows so secrets never enter argv or stdout.
const PS_INTEROP_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$utf8 = New-Object System.Text.UTF8Encoding($false)',
  '[Console]::InputEncoding = $utf8',
  '[Console]::OutputEncoding = $utf8',
  '$in = [Console]::In.ReadToEnd() | ConvertFrom-Json',
  '$dir = [string]$in.dataDir',
  '$epPath = Join-Path $dir "control-api\\endpoint.json"',
  '$tkPath = Join-Path $dir "control-api\\token"',
  'if (-not (Test-Path $epPath) -or -not (Test-Path $tkPath)) { Write-Output \'{"ok":false,"error":"control_api_disabled"}\'; exit 0 }',
  '$ep = Get-Content -LiteralPath $epPath -Raw -Encoding UTF8 | ConvertFrom-Json',
  'if ($ep.protocol -ne 1 -or -not ($ep.port -is [int] -or $ep.port -is [long]) -or $ep.port -lt 1 -or $ep.port -gt 65535) { Write-Output \'{"ok":false,"error":"unsupported_endpoint"}\'; exit 0 }',
  '$token = (Get-Content -LiteralPath $tkPath -Raw -Encoding UTF8).Trim()',
  'if ($token -notmatch "^[A-Za-z0-9_-]{1,256}$") { Write-Output \'{"ok":false,"error":"invalid_token"}\'; exit 0 }',
  '$uri = "http://127.0.0.1:$($ep.port)$([string]$in.route)"',
  '$req = [System.Net.HttpWebRequest]::Create($uri)',
  '$req.AllowAutoRedirect = $false',
  '$req.Method = [string]$in.method',
  '$req.Timeout = [int]$in.timeoutMs',
  '$req.ReadWriteTimeout = [int]$in.timeoutMs',
  '$req.Headers.Add("Authorization", "Bearer " + $token)',
  'if ($in.method -eq "POST") {',
  '  $bytes = $utf8.GetBytes([string]$in.bodyJson)',
  '  $req.ContentType = "application/json"',
  '  $req.ContentLength = $bytes.Length',
  '  $s = $req.GetRequestStream(); $s.Write($bytes, 0, $bytes.Length); $s.Close()',
  '}',
  '$status = 0; $raw = ""',
  'try {',
  '  $res = [System.Net.HttpWebResponse]$req.GetResponse()',
  '  $status = [int]$res.StatusCode',
  '  $sr = New-Object System.IO.StreamReader($res.GetResponseStream(), $utf8)',
  '  $raw = $sr.ReadToEnd(); $sr.Close(); $res.Close()',
  '} catch [System.Net.WebException] {',
  '  if ($_.Exception.Response) {',
  '    $res = [System.Net.HttpWebResponse]$_.Exception.Response',
  '    $status = [int]$res.StatusCode',
  '    $sr = New-Object System.IO.StreamReader($res.GetResponseStream(), $utf8)',
  '    $raw = $sr.ReadToEnd(); $sr.Close(); $res.Close()',
  '  } else {',
  '    $code = if ($_.Exception.Status -eq [System.Net.WebExceptionStatus]::Timeout) { "request_timeout" } else { "connection_lost" }',
  '    Write-Output (ConvertTo-Json @{ ok = $false; error = $code } -Compress); exit 0',
  '  }',
  '}',
  'if ($utf8.GetByteCount($raw) -gt 2097152) { Write-Output \'{"ok":false,"error":"response_too_large"}\'; exit 0 }',
  'Write-Output (ConvertTo-Json @{ ok = $true; status = $status; raw = $raw } -Compress)'
].join('; ');

export function runWslInterop({ winDataDir, route, body, timeoutMs = 25_000, spawnFn = spawn }) {
  return new Promise((resolve, reject) => {
    if (typeof route !== 'string' || !route.startsWith('/v1/')) {
      reject(new Error('invalid_request'));
      return;
    }
    const payload = JSON.stringify({
      dataDir: winDataDir,
      method: body === undefined ? 'GET' : 'POST',
      route,
      bodyJson: body === undefined ? '' : JSON.stringify(body),
      timeoutMs
    });
    let child;
    try {
      child = spawnFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_INTEROP_SCRIPT], {
        stdio: ['pipe', 'pipe', 'ignore']
      });
    } catch {
      reject(new Error('wsl_interop_unavailable'));
      return;
    }
    let size = 0;
    const chunks = [];
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      done(reject, new Error('request_timeout'));
    }, timeoutMs + 5_000);
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BYTES + 65_536) {
        child.kill();
        done(reject, new Error('response_too_large'));
      } else {
        chunks.push(chunk);
      }
    });
    child.on('error', () => done(reject, new Error('wsl_interop_unavailable')));
    child.on('close', code => {
      if (code !== 0) { done(reject, new Error('wsl_interop_failed')); return; }
      try {
        const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8').trim());
        if (!envelope.ok) {
          done(reject, new Error(ERROR_CODE_RE.test(envelope.error ?? '') ? envelope.error : 'wsl_interop_failed'));
          return;
        }
        const value = JSON.parse(envelope.raw);
        if (envelope.status < 200 || envelope.status >= 300) {
          done(reject, new Error(sanitizeServerError(value, envelope.status)));
        } else {
          done(resolve, value);
        }
      } catch {
        done(reject, new Error('invalid_response'));
      }
    });
    child.stdin.end(payload, 'utf8');
  });
}

export function streamUpdates(connection, route, from, durationMs, limit, emit) {
  return new Promise((resolve, reject) => {
    let finished = false;
    let count = 0;
    let nextFrom = from;
    const finish = (reason, error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      req.destroy();
      emit({ end: reason, nextFrom });
      if (error) reject(error); else resolve();
    };
    const req = http.get({
      hostname: '127.0.0.1',
      port: connection.port,
      path: route,
      headers: { authorization: 'Bearer ' + connection.token, accept: 'text/event-stream' }
    }, res => {
      if (res.statusCode !== 200 || !res.headers['content-type']?.startsWith('text/event-stream')) {
        finish('refused', new Error('http_' + res.statusCode)); return;
      }
      const decoder = new StringDecoder('utf8');
      let buffer = '';
      res.on('data', chunk => {
        if (finished) return;
        buffer += decoder.write(chunk);
        try {
          let boundary;
          while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
            const frame = buffer.slice(0, boundary.index);
            buffer = buffer.slice(boundary.index + boundary[0].length);
            if (Buffer.byteLength(frame) > 65536) throw new Error('frame_too_large');
            const lines = frame.split(/\r?\n/);
            const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
            if (!data) continue;
            const value = JSON.parse(data);
            if (lines.some(line => line === 'event: end')) {
              const reason = value.reason;
              if (!['stopped', 'max_duration', 'slow_consumer', 'session_gone', 'error'].includes(reason)) throw new Error('invalid_event');
              finish(reason, ['slow_consumer', 'session_gone', 'error'].includes(reason) ? new Error(reason === 'error' ? 'stream_error' : reason) : undefined);
              return;
            }
            const id = lines.find(line => line.startsWith('id:'))?.slice(3).trim();
            if (!/^\d{1,8}$/.test(id ?? '') || value.seq !== Number(id)) throw new Error('invalid_event');
            if (value.seq < from) continue;
            nextFrom = Math.max(nextFrom, value.seq + 1);
            emit({ event: value, nextFrom });
            if (++count >= limit) { finish('limit'); return; }
          }
          if (Buffer.byteLength(buffer) > 65536) throw new Error('frame_too_large');
        } catch {
          finish('invalid_stream', new Error('invalid_stream'));
        }
      });
      res.on('end', () => finish('closed', new Error('stream_closed')));
      res.on('error', () => finish('connection_lost', new Error('connection_lost')));
    });
    const timer = setTimeout(() => finish('duration'), durationMs);
    req.on('error', () => finish('connection_lost', new Error('connection_lost')));
  });
}

export function createClient({
  dataDir,
  isWsl = false,
  allowWslFallback = true,
  readCredentials = credentials,
  directRequestFn = directRequest,
  interopRequestFn = runWslInterop,
  streamUpdatesFn = streamUpdates
}) {
  let mode = null;
  let cachedConnection = null;

  async function ensureConnection() {
    if (!cachedConnection) cachedConnection = await readCredentials(dataDir);
    return cachedConnection;
  }

  return {
    get transport() { return mode; },
    async request(route, body, options) {
      const winDataDir = isWsl && allowWslFallback ? toWindowsPath(dataDir) : null;
      if (mode === 'wsl-interop') {
        return interopRequestFn({ winDataDir, route, body, timeoutMs: options?.timeoutMs });
      }
      const connection = await ensureConnection();
      try {
        const result = await directRequestFn(connection, route, body, options);
        mode = 'direct';
        return result;
      } catch (error) {
        if (error.message === 'connection_refused' && mode === null && winDataDir) {
          try {
            const result = await interopRequestFn({ winDataDir, route, body, timeoutMs: options?.timeoutMs });
            mode = 'wsl-interop';
            return result;
          } catch (interopError) {
            if (interopError.message === 'wsl_interop_unavailable') throw error;
            throw interopError;
          }
        }
        throw error;
      }
    },
    async stream(route, from, durationMs, limit, emit) {
      const connection = await ensureConnection();
      return streamUpdatesFn(connection, route, from, durationMs, limit, emit);
    }
  };
}
