#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readJson, COMMANDS, fail } from '../src/validators.mjs';
import { executeCommand, HELP_TEXT } from '../src/commands.mjs';

const PKG_VERSION = '0.2.0';
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
const ALLOWED_ERROR_RE = /^[a-z_0-9]+(?:: enable Local control API in CoS Settings > General > For developers)?$/;

let cosMeta = {};
try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'data-dir': { type: 'string' },
      'request-file': { type: 'string' },
      'no-wsl-fallback': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' }
    }
  });

  if (values.help || (positionals.length === 1 && positionals[0] === 'help')) {
    process.stdout.write(HELP_TEXT + '\n');
    process.exitCode = 0;
  } else if (values.version) {
    emit({ name: 'cos-bridge', version: PKG_VERSION });
    process.exitCode = 0;
  } else {
    if (positionals.length !== 1 || !COMMANDS.includes(positionals[0])) fail('unknown_command');
    const command = positionals[0];
    const input = values['request-file'] ? await readJson(values['request-file']) : {};
    const noWslFallback = values['no-wsl-fallback'] === true || process.env.COS_BRIDGE_NO_WSL_FALLBACK === '1';
    cosMeta = await executeCommand({
      command,
      input,
      dataDirFlag: values['data-dir'],
      noWslFallback,
      emit
    }) ?? {};
  }
} catch (error) {
  const meta = error.cosMeta ?? cosMeta;
  emit({
    error: ALLOWED_ERROR_RE.test(error.message) ? error.message : 'bridge_error',
    ...(meta.operationId ? { inputId: meta.operationId, recovery: 'Inspect inputs before retrying. Never resend an unconfirmed delivery.' } : {}),
    ...(meta.targetSessionId ? { sessionId: meta.targetSessionId, recovery: 'Inspect session live state and events before retrying.' } : {}),
    ...(meta.workerOwnerId ? { ownerId: meta.workerOwnerId, recovery: 'Inspect agents and reports before retrying a worker mutation.' } : {})
  });
  process.exitCode = 1;
}
