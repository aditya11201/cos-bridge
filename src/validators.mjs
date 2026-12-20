import { promises as fs } from 'node:fs';

export const MAX_BYTES = 2 * 1024 * 1024;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const SESSION_RE = /^[0-9a-z-]{8,64}$/;
export const CURSOR_RE = /^\d{1,16}\.[0-9a-z-]{8,64}$/;
export const REASONING_EFFORTS = ['pro', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

export const COMMANDS = [
  'delegate',
  'message',
  'reports',
  'ack',
  'send',
  'cancel',
  'stop',
  'inputs',
  'health',
  'status',
  'models',
  'sessions',
  'session',
  'agents',
  'swarm',
  'log',
  'updates',
  'doctor',
  'help'
];

// Mirrors CoS v2.1.61 src/main/control-reads.ts.
export const EVENT_KINDS = ['session_start', 'user_message', 'assistant_message', 'native_image', 'progress', 'page_tool',
  'turn_start', 'turn_end', 'chat_error', 'tool_call', 'note', 'agent_message', 'handoff'];
export const DEFAULT_EVENT_KINDS = ['user_message', 'assistant_message', 'progress', 'agent_message', 'turn_start', 'turn_end', 'chat_error'];
export const INPUT_STATES = ['queued', 'browser', 'tool', 'sent', 'cancelled', 'failed'];
export const LOG_LEVELS = ['info', 'warn', 'error'];

export const fail = code => { throw new Error(code); };

export function list(value, allowed, fallback) {
  if (value === undefined) return fallback;
  if (!Array.isArray(value) || value.length < 1 || value.some(item => !allowed.includes(item))) fail('invalid_kinds');
  return [...new Set(value)].join(',');
}

export function object(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) {
    fail('invalid_request');
  }
  return value;
}

export function text(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail('invalid_text');
  return value;
}

export function address(value, pattern) {
  if (typeof value !== 'string' || !pattern.test(value)) fail('invalid_id');
  return value;
}

export function integer(value, fallback, min, max) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) fail('invalid_number');
  return value;
}

export async function readJson(file, max = MAX_BYTES) {
  const handle = await fs.open(file, 'r');
  try {
    const buffer = Buffer.alloc(max + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > max) fail('file_too_large');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead)));
  } finally {
    await handle.close();
  }
}

export function sendBody(value) {
  object(value, ['id', 'sessionId', 'projectId', 'interrupt', 'model', 'reasoningEffort', 'text']);
  const body = { id: address(value.id, UUID_RE) };
  if (value.sessionId !== undefined) body.sessionId = address(value.sessionId, SESSION_RE);
  if (value.projectId !== undefined) body.projectId = address(value.projectId, UUID_RE);
  if (body.sessionId && body.projectId) fail('project_requires_new_chat');
  if (value.interrupt !== undefined) {
    if (typeof value.interrupt !== 'boolean') fail('invalid_interrupt');
    body.interrupt = value.interrupt;
  }
  if ((value.model === undefined) !== (value.reasoningEffort === undefined)) {
    fail('model_effort_together');
  }
  if (value.model !== undefined) {
    if (typeof value.model !== 'string' || !value.model.trim() || value.model.length > 80) fail('invalid_model');
    body.model = value.model;
  }
  if (value.reasoningEffort !== undefined) {
    if (typeof value.reasoningEffort !== 'string' || !REASONING_EFFORTS.includes(value.reasoningEffort)) fail('invalid_effort');
    body.reasoningEffort = value.reasoningEffort;
  }
  body.text = text(value.text, 64_000);
  return body;
}

export function cancelRequest(value) {
  object(value, ['id', 'dismissUnconfirmed']);
  const id = address(value.id, UUID_RE);
  const body = {};
  if (value.dismissUnconfirmed !== undefined) {
    if (typeof value.dismissUnconfirmed !== 'boolean') fail('invalid_request');
    body.dismissUnconfirmed = value.dismissUnconfirmed;
  }
  return { id, route: `/v1/inputs/${id}/cancel`, body };
}

export function stopRequest(value) {
  object(value, ['sessionId', 'turnId']);
  const sessionId = address(value.sessionId, SESSION_RE);
  if (typeof value.turnId !== 'string' || !value.turnId.trim() || value.turnId.length > 256) fail('invalid_turn_id');
  return { sessionId, route: `/v1/sessions/${sessionId}/stop`, body: { turnId: value.turnId } };
}

export function workerRequest(value, command) {
  const fields = { delegate: ['context', 'workers', 'projectId'], message: ['messages'], ack: ['messageIds'], agents: [], reports: [] };
  object(value, ['ownerId', 'runId', ...fields[command]]);
  const ownerId = address(value.ownerId, UUID_RE);
  const { ownerId: _owner, ...body } = value;
  if (body.runId !== undefined) address(body.runId, UUID_RE);
  if (command === 'delegate') {
    if (body.context !== undefined) text(body.context, 4000);
    if (body.projectId !== undefined) address(body.projectId, UUID_RE);
    if (!Array.isArray(body.workers) || body.workers.length < 1 || body.workers.length > 8) fail('invalid_workers');
    for (const worker of body.workers) {
      object(worker, ['label', 'task']);
      text(worker.task, 4000);
      if (worker.label !== undefined) text(worker.label, 60);
    }
  }
  if (command === 'message') {
    if (!Array.isArray(body.messages) || body.messages.length < 1 || body.messages.length > 16) fail('invalid_messages');
    for (const message of body.messages) {
      object(message, ['to', 'text', 'label']);
      address(message.to, /^worker-[1-9][0-9]{0,5}$/);
      text(message.text, 4000);
      if (message.label !== undefined) text(message.label, 60);
    }
  }
  if (command === 'ack') {
    if (!Array.isArray(body.messageIds) || body.messageIds.length < 1 || body.messageIds.length > 128) fail('invalid_messages');
    body.messageIds.forEach(id => address(id, /^[A-Za-z0-9_-]{1,100}$/));
  }
  const suffix = { delegate: '/spawn', message: '/message', ack: '/ack', agents: '', reports: '/reports' }[command];
  const route = '/v1/workers/' + ownerId + suffix;
  return {
    ownerId,
    route: ['agents', 'reports'].includes(command) ? route + (body.runId ? '?runId=' + body.runId : '') : route,
    body: ['agents', 'reports'].includes(command) ? undefined : body
  };
}
