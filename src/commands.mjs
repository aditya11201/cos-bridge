import { readEndpointMetadata, readSafeConfigFlags, resolveDataDir } from './discovery.mjs';
import { createClient } from './transport.mjs';
import {
  address,
  cancelRequest,
  CURSOR_RE,
  DEFAULT_EVENT_KINDS,
  EVENT_KINDS,
  fail,
  INPUT_STATES,
  list,
  LOG_LEVELS,
  integer,
  object,
  sendBody,
  SESSION_RE,
  stopRequest,
  UUID_RE,
  workerRequest
} from './validators.mjs';

export const HELP_TEXT = [
  'Usage: cos-bridge <command> [--request-file <file>] [--data-dir <dir>] [--no-wsl-fallback]',
  '       cos-bridge --help | --version',
  '',
  'Commands:',
  '  health     Control API protocol, version, and advertised routes',
  '  status     Connection, bridge, plugin, update, and active tool call state',
  '  models     Account-observed ChatGPT models and reasoning efforts',
  '  doctor     Diagnose data dir, WSL mode, config flags, and reachability (no secrets)',
  '  sessions   List recorded chats ({ limit?, cursor? })',
  '  session    Read session state ({ sessionId, live?: true })',
  '  updates    Stream or page session events ({ sessionId, from? | before? | after?, kinds?, durationMs?, limit? })',
  '  send       Send message or open new chat ({ id, text, sessionId?, projectId?, interrupt?, model?, reasoningEffort? })',
  '  cancel     Cancel unsent or dismiss unconfirmed message ({ id, dismissUnconfirmed? })',
  '  stop       Stop active turn ({ sessionId, turnId })',
  '  inputs     Inspect outbox delivery receipts ({ id?, state?, limit? })',
  '  delegate   Spawn broker workers ({ ownerId, workers, context?, projectId?, runId? })',
  '  message    Message sleeping/active workers ({ ownerId, messages, runId? })',
  '  agents     Inspect worker states ({ ownerId, runId? })',
  '  swarm      Inspect every worker family across owners ({})',
  '  log        Read the app activity log ({ limit?, since?, level?: [info|warn|error] })',
  '  reports    Read unread worker reports ({ ownerId, runId? })',
  '  ack        Acknowledge consumed report ids ({ ownerId, messageIds, runId? })',
  '',
  'Environment:',
  '  COS_DATA_DIR                Override Chat On Steroids userData directory',
  '  COS_BRIDGE_NO_WSL_FALLBACK  Set to 1 to disable WSL2 NAT powershell.exe fallback'
].join('\n');

function buildDoctorHints({ wsl, endpoint, config, connection, health }) {
  const hints = [];
  if (!endpoint.present) {
    if (config?.controlApi?.enabled === false) {
      hints.push('Enable Local control API in CoS Settings > General > For developers.');
    } else {
      hints.push('Start Chat On Steroids and enable Local control API in Settings > General > For developers.');
    }
  }
  if (config?.controlApi?.enabled === true && config.controlApi.allowActions === false) {
    hints.push('Enable Allow actions in CoS Settings > General > For developers to send messages or run workers.');
  }
  if (config?.multiAgent?.enabled === false) {
    hints.push('Enable multi-agent workers in CoS to use delegate, message, agents, reports, and ack.');
  }
  if (wsl.isWsl && connection.transport === 'wsl-interop') {
    hints.push('Connected via WSL2 NAT interop fallback. Enable networkingMode=mirrored and hostAddressLoopback=true in .wslconfig for direct SSE streaming.');
  }
  if (wsl.isWsl && connection.error === 'connection_refused') {
    hints.push('WSL2 cannot reach Windows 127.0.0.1. Enable networkingMode=mirrored and hostAddressLoopback=true in .wslconfig, or ensure powershell.exe interop is enabled.');
  }
  if (health && Array.isArray(health.routes) && !health.routes.includes('/v1/workers/{ownerId}')) {
    hints.push('Installed CoS build does not advertise /v1/workers/{ownerId}. Update Chat On Steroids.');
  }
  return hints;
}

export async function runDoctor({ resolved, client }) {
  const endpoint = await readEndpointMetadata(resolved.dir);
  const config = await readSafeConfigFlags(resolved.dir);
  let health = null;
  let error = null;
  if (endpoint.present && endpoint.valid) {
    try {
      health = await client.request('/v1/health', undefined, { timeoutMs: 5_000 });
    } catch (err) {
      error = err.message;
    }
  } else if (!endpoint.present) {
    error = 'control_api_disabled';
  } else {
    error = endpoint.error ?? 'unsupported_endpoint';
  }
  const connection = {
    reachable: health !== null,
    transport: client.transport,
    ...(error ? { error } : {})
  };
  return {
    ok: connection.reachable,
    platform: process.platform,
    node: process.version,
    wsl: resolved.wsl,
    dataDir: resolved.dir,
    dataDirSource: resolved.source,
    endpoint,
    config,
    connection,
    health: health ? {
      protocol: health.protocol,
      appVersion: health.appVersion ?? endpoint.appVersion ?? null,
      actionsEnabled: health.actions?.enabled === true,
      routes: Array.isArray(health.routes) ? health.routes : [],
      actionRoutes: Array.isArray(health.actions?.routes) ? health.actions.routes : []
    } : null,
    hints: buildDoctorHints({ wsl: resolved.wsl, endpoint, config, connection, health })
  };
}

export async function executeCommand({
  command,
  input = {},
  dataDirFlag,
  noWslFallback = false,
  emit,
  resolveDataDirFn = resolveDataDir,
  createClientFn = createClient
}) {
  const resolved = await resolveDataDirFn({ flagDir: dataDirFlag });
  const client = createClientFn({
    dataDir: resolved.dir,
    isWsl: resolved.wsl.isWsl,
    allowWslFallback: !noWslFallback
  });

  if (command === 'doctor') {
    object(input, []);
    emit(await runDoctor({ resolved, client }));
    return {};
  }

  let body;
  let route;
  let operationId;
  let workerOwnerId;
  let targetSessionId;
  let requiredReadRoute;
  let requiredActionRoute;

  switch (command) {
    case 'send':
      body = sendBody(input);
      operationId = body.id;
      route = '/v1/inputs';
      break;
    case 'cancel': {
      const req = cancelRequest(input);
      operationId = req.id;
      route = req.route;
      body = req.body;
      requiredActionRoute = 'POST /v1/inputs/{id}/cancel';
      break;
    }
    case 'stop': {
      const req = stopRequest(input);
      targetSessionId = req.sessionId;
      route = req.route;
      body = req.body;
      requiredActionRoute = 'POST /v1/sessions/{id}/stop';
      break;
    }
    case 'inputs': {
      object(input, ['id', 'state', 'limit']);
      if (input.id !== undefined) address(input.id, UUID_RE);
      const query = new URLSearchParams({ limit: String(integer(input.limit, 500, 1, 500)) });
      const state = list(input.state, INPUT_STATES);
      if (state) query.set('state', state);
      route = '/v1/inputs?' + query;
      break;
    }
    case 'log': {
      object(input, ['limit', 'since', 'level']);
      const query = new URLSearchParams();
      if (input.limit !== undefined) query.set('limit', String(integer(input.limit, 0, 1, 500)));
      if (input.since !== undefined) query.set('since', String(integer(input.since, 0, 0, Number.MAX_SAFE_INTEGER)));
      const level = list(input.level, LOG_LEVELS);
      if (level) query.set('level', level);
      route = '/v1/log' + (query.size ? '?' + query : '');
      break;
    }
    case 'swarm':
      object(input, []);
      route = '/v1/agents';
      break;
    case 'models':
      object(input, []);
      route = '/v1/models';
      requiredReadRoute = '/v1/models';
      break;
    case 'sessions': {
      object(input, ['limit', 'cursor']);
      const query = new URLSearchParams({ limit: String(integer(input.limit, 20, 1, 50)) });
      if (input.cursor !== undefined) query.set('cursor', address(input.cursor, CURSOR_RE));
      route = '/v1/sessions?' + query;
      break;
    }
    case 'session':
      object(input, ['sessionId', 'live']);
      if (input.live !== undefined && typeof input.live !== 'boolean') fail('invalid_request');
      route = '/v1/sessions/' + address(input.sessionId, SESSION_RE) + (input.live === false ? '' : '?live=1');
      break;
    case 'delegate':
    case 'message':
    case 'reports':
    case 'ack':
    case 'agents': {
      const worker = workerRequest(input, command);
      workerOwnerId = worker.ownerId;
      route = worker.route;
      body = worker.body;
      break;
    }
    case 'updates': {
      object(input, ['sessionId', 'from', 'before', 'after', 'kinds', 'durationMs', 'limit']);
      integer(input.durationMs, 30_000, 1, 45_000);
      integer(input.limit, 100, 1, 100);
      // CoS rejects mixing cursors: `from` follows live revisions, `before`/`after` page history positions.
      if ([input.from, input.before, input.after].filter(v => v !== undefined).length > 1) fail('invalid_cursor');
      integer(input.before, 1, 1, 10_000_000);
      integer(input.after, 0, 0, 10_000_000);
      const query = new URLSearchParams({
        from: String(integer(input.from, 0, 0, 10_000_000)),
        kinds: list(input.kinds, EVENT_KINDS, DEFAULT_EVENT_KINDS.join(','))
      });
      route = '/v1/sessions/' + address(input.sessionId, SESSION_RE) + '/events/stream?' + query;
      break;
    }
    default:
      object(input, []);
      route = '/v1/' + command;
  }

  const meta = { operationId, workerOwnerId, targetSessionId };

  try {
    if (workerOwnerId || requiredReadRoute || requiredActionRoute) {
      const health = await client.request('/v1/health');
      if (health.protocol !== 1) fail('unsupported_endpoint');
      if (workerOwnerId && !health.routes?.includes('/v1/workers/{ownerId}')) fail('worker_broker_unavailable');
      if (requiredReadRoute && !health.routes?.includes(requiredReadRoute)) {
        fail(command === 'models' ? 'models_unavailable' : 'route_unavailable');
      }
      if (requiredActionRoute && Array.isArray(health.actions?.routes) && !health.actions.routes.includes(requiredActionRoute)) {
        fail(command === 'cancel' ? 'cancel_unavailable' : command === 'stop' ? 'stop_unavailable' : 'route_unavailable');
      }
    }

    if (command === 'updates') {
      const health = await client.request('/v1/health');
      if (health.protocol !== 1 || !Array.isArray(health.routes)) fail('unsupported_endpoint');
      const history = input.before !== undefined || input.after !== undefined;
      const canStream = !history && client.transport !== 'wsl-interop' && health.routes.includes('/v1/sessions/{id}/events/stream');
      if (canStream) {
        await client.stream(route, input.from ?? 0, input.durationMs ?? 30_000, input.limit ?? 100, emit);
      } else {
        const streamQuery = new URLSearchParams(route.split('?')[1]);
        const cursor = input.before !== undefined ? ['before', input.before] : input.after !== undefined ? ['after', input.after] : ['from', streamQuery.get('from')];
        const pageQuery = new URLSearchParams([
          [cursor[0], String(cursor[1])],
          ['limit', String(input.limit ?? 100)],
          ['kinds', streamQuery.get('kinds')]
        ]);
        const page = await client.request(route.split('/events/stream')[0] + '/events?' + pageQuery);
        let nextFrom = input.from ?? 0;
        for (const event of page.events) {
          nextFrom = Math.max(nextFrom, event.seq + 1);
          emit({ event, nextFrom });
        }
        emit({ end: 'page', nextFrom: page.nextFrom });
      }
      return meta;
    }

    const result = await client.request(route, body);
    if (command === 'inputs' && input.id) {
      emit({
        input: result.inputs.find(row => row.id === input.id) ?? null,
        missing: 'A missing row does not prove it was never sent; the outbox retains limited history.'
      });
    } else {
      emit(result);
    }
    return meta;
  } catch (error) {
    error.cosMeta = meta;
    throw error;
  }
}
