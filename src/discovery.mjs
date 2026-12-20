import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJson } from './validators.mjs';

const EXCLUDED_WIN_USERS = new Set(['All Users', 'Default', 'Default User', 'Public']);

function runExecFile(cmd, args, timeout = 3_000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout.trim());
    });
  });
}

export function detectWsl({
  platform = process.platform,
  env = process.env,
  readProcVersion = () => {
    try { return readFileSync('/proc/version', 'utf8'); } catch { return ''; }
  }
} = {}) {
  if (platform !== 'linux') return { isWsl: false, distro: null };
  const distro = env.WSL_DISTRO_NAME?.trim() || null;
  if (distro || env.WSL_INTEROP) return { isWsl: true, distro };
  const version = readProcVersion();
  return { isWsl: /microsoft|wsl/i.test(version), distro: null };
}

export function toWindowsPath(posixPath) {
  if (typeof posixPath !== 'string') return null;
  const match = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/.exec(posixPath);
  if (!match) return null;
  const drive = match[1].toUpperCase();
  const rest = (match[2] ?? '').replace(/\//g, '\\');
  return rest ? `${drive}:\\${rest}` : `${drive}:\\`;
}

export function nativeUserData({
  platform = process.platform,
  env = process.env,
  homedir = os.homedir()
} = {}) {
  if (platform === 'win32') {
    if (!env.APPDATA) throw new Error('data_dir_required');
    return path.join(env.APPDATA, 'chat-on-steroids');
  }
  if (platform === 'darwin') {
    return path.join(homedir, 'Library/Application Support', 'chat-on-steroids');
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(homedir, '.config'), 'chat-on-steroids');
}

function hasEndpoint(dir, exists) {
  return exists(path.join(dir, 'control-api/endpoint.json'));
}

export async function resolveDataDir({
  flagDir,
  env = process.env,
  platform = process.platform,
  homedir = os.homedir(),
  exists = existsSync,
  listDir = dir => readdirSync(dir, { withFileTypes: true }),
  readProcVersion,
  readAppDataWin = () => runExecFile('cmd.exe', ['/d', '/c', 'echo', '%APPDATA%']),
  wslpath = winPath => runExecFile('wslpath', ['-u', winPath]),
  usersRoot = '/mnt/c/Users'
} = {}) {
  const wsl = detectWsl({ platform, env, readProcVersion });
  if (flagDir !== undefined) {
    if (typeof flagDir !== 'string' || !flagDir.trim()) throw new Error('data_dir_required');
    return { dir: flagDir.trim(), source: 'flag', wsl };
  }
  if (env.COS_DATA_DIR?.trim()) return { dir: env.COS_DATA_DIR.trim(), source: 'env', wsl };

  const nativeDir = nativeUserData({ platform, env, homedir });
  if (hasEndpoint(nativeDir, exists) || !wsl.isWsl) {
    return { dir: nativeDir, source: 'native', wsl };
  }

  let fallbackExisting = null;

  try {
    const rawAppData = (await readAppDataWin()).trim();
    if (rawAppData && !rawAppData.includes('%APPDATA%')) {
      const posixAppData = (await wslpath(rawAppData)).trim();
      if (posixAppData) {
        const candidate = path.posix.join(posixAppData, 'chat-on-steroids');
        if (hasEndpoint(candidate, exists)) {
          return { dir: candidate, source: 'wsl-interop', wsl };
        }
        if (exists(candidate)) fallbackExisting = { dir: candidate, source: 'wsl-interop', wsl };
      }
    }
  } catch {
    // Interop may be disabled or cmd.exe/wslpath unavailable; fall through to /mnt/c scan.
  }

  try {
    const entries = listDir(usersRoot);
    for (const entry of entries) {
      if (!entry.isDirectory?.() || EXCLUDED_WIN_USERS.has(entry.name)) continue;
      const candidate = path.posix.join(usersRoot, entry.name, 'AppData/Roaming/chat-on-steroids');
      if (hasEndpoint(candidate, exists)) {
        return { dir: candidate, source: 'wsl-scan', wsl };
      }
      if (!fallbackExisting && exists(candidate)) {
        fallbackExisting = { dir: candidate, source: 'wsl-scan', wsl };
      }
    }
  } catch {
    // No mounted Windows Users directory.
  }

  if (fallbackExisting) return fallbackExisting;
  return { dir: nativeDir, source: 'native', wsl };
}

export async function readEndpointMetadata(directory) {
  try {
    const endpoint = await readJson(path.join(directory, 'control-api/endpoint.json'), 4096);
    if (!endpoint || typeof endpoint !== 'object' || Array.isArray(endpoint)) return { present: true, valid: false };
    const valid = endpoint.protocol === 1 && Number.isInteger(endpoint.port) && endpoint.port >= 1 && endpoint.port <= 65535;
    return {
      present: true,
      valid,
      protocol: typeof endpoint.protocol === 'number' ? endpoint.protocol : null,
      port: Number.isInteger(endpoint.port) ? endpoint.port : null,
      pid: Number.isInteger(endpoint.pid) ? endpoint.pid : null,
      appVersion: typeof endpoint.appVersion === 'string' ? endpoint.appVersion : null
    };
  } catch (error) {
    if (error.code === 'ENOENT') return { present: false, valid: false };
    return { present: true, valid: false, error: 'invalid_endpoint' };
  }
}

export async function readSafeConfigFlags(directory) {
  try {
    const cfg = await readJson(path.join(directory, 'config.json'), 512 * 1024);
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return null;
    const controlApi = cfg.controlApi && typeof cfg.controlApi === 'object' ? cfg.controlApi : null;
    const multiAgent = cfg.multiAgent && typeof cfg.multiAgent === 'object' ? cfg.multiAgent : null;
    return {
      controlApi: controlApi ? {
        enabled: controlApi.enabled === true,
        allowActions: controlApi.allowActions === true
      } : null,
      multiAgent: multiAgent ? {
        enabled: multiAgent.enabled === true,
        maxWorkers: Number.isInteger(multiAgent.maxWorkers) ? multiAgent.maxWorkers : null
      } : null
    };
  } catch {
    return null;
  }
}

export async function credentials(directory) {
  try {
    const endpoint = await readJson(path.join(directory, 'control-api/endpoint.json'), 4096);
    if (endpoint.protocol !== 1 || !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) {
      throw new Error('unsupported_endpoint');
    }
    const token = (await fs.readFile(path.join(directory, 'control-api/token'), 'utf8')).trim();
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(token)) throw new Error('invalid_token');
    return { port: endpoint.port, token };
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error('control_api_disabled: enable Local control API in CoS Settings > General > For developers');
    }
    throw error;
  }
}
