#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {
  RESPONSE_CODES,
  createEnvelope,
  exitCodeForResponse,
} from '../src/contracts/schemas.js';
import { isPlainObject } from '../src/contracts/validate.js';
import {
  initConfig,
  listProfiles,
  loadConfig,
  removeProfile,
  setProfile,
  useProfile,
} from '../src/config/store.js';
import { runOnce } from '../src/runner/run-once.js';

const USAGE_TEXT = `Usage:
  ddo-swarm run (--input <task.json|-> | --prompt-file <path> | --prompt <text>)
    [--profile <name>] [--model <model>] [--config <path>]
    [--run-id <id>] [--call-id <id>] [--parent-call-id <id>]
    [--session-id <id>] [--attempt <n>] [--system-prompt <text>]
    [--context-file <path>...] [--cwd <dir>] [--log-dir <dir>]
    [--timeout <ms>] [--json]

  ddo-swarm config init [--force] [--json]
  ddo-swarm config list [--config <path>] [--json]
  ddo-swarm config use <name> [--json]
  ddo-swarm config set <name> --kind agy-cli|stub
    [--command <cmd>] [--model <model>] [--effort <level>] [--mode <mode>]
    [--sandbox] [--disable-slash-commands] [--no-server]
    [--extra-arg <arg>...] [--timeout <ms>] [--disabled] [--activate] [--json]
  ddo-swarm config remove <name> [--json]
`;

/**
 * Emit a ResponseEnvelope either as JSON or concise human text and return process exit code.
 * @param {import('../src/contracts/schemas.js').ResponseEnvelope} envelope
 * @param {boolean} asJson
 * @param {(env: import('../src/contracts/schemas.js').ResponseEnvelope) => string} formatText
 * @returns {0 | 1 | 2}
 */
function emit(envelope, asJson, formatText) {
  if (asJson) {
    process.stdout.write(JSON.stringify(envelope) + '\n');
  } else {
    const out = formatText(envelope);
    if (envelope.code === RESPONSE_CODES.OK) {
      process.stdout.write(out + '\n');
    } else {
      process.stderr.write(out + '\n');
    }
  }
  return exitCodeForResponse(envelope.code);
}

/**
 * Parse a positive integer flag value.
 * @param {string} flag
 * @param {string} raw
 * @returns {number}
 */
function parsePositiveInt(flag, raw) {
  if (!/^\d+$/.test(raw)) {
    throw { code: RESPONSE_CODES.CLI_USAGE_ERROR, message: `${flag} must be a positive integer` };
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    throw { code: RESPONSE_CODES.CLI_USAGE_ERROR, message: `${flag} must be a positive integer` };
  }
  return num;
}

/**
 * Simple deterministic argv parser preserving repeated flags and positional arguments.
 * @param {string[]} argv
 * @param {Set<string>} boolFlags
 * @param {Set<string>} arrayFlags
 */
function parseArgs(argv, boolFlags, arrayFlags = new Set()) {
  /** @type {string[]} */
  const positionals = [];
  /** @type {Record<string, any>} */
  const flags = {};

  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!tok.startsWith('--')) {
      positionals.push(tok);
      continue;
    }
    const name = tok.slice(2);
    if (boolFlags.has(name)) {
      flags[name] = true;
      continue;
    }
    if (i + 1 >= argv.length) {
      throw { code: RESPONSE_CODES.CLI_USAGE_ERROR, message: `missing value for --${name}` };
    }
    const value = argv[++i];
    if (arrayFlags.has(name)) {
      if (!flags[name]) flags[name] = [];
      flags[name].push(value);
    } else {
      flags[name] = value;
    }
  }

  return { positionals, flags };
}

/**
 * Read all of stdin as UTF-8 text.
 * @returns {Promise<string>}
 */
function readStdinText() {
  return new Promise((resolve, reject) => {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buf += String(chunk);
    });
    process.stdin.on('end', () => resolve(buf));
    process.stdin.on('error', reject);
  });
}

/**
 * @param {import('../src/contracts/schemas.js').ResponseEnvelope} env
 */
function formatConfigText(env) {
  if (env.code !== RESPONSE_CODES.OK || !env.data) {
    const detail = env.data ? ` ${JSON.stringify(env.data)}` : '';
    return `[${env.code}] ${env.message}${detail}`;
  }
  const d = /** @type {any} */ (env.data);
  const lines = [`Config (${d.source}): ${d.configPath}`, `Active profile: ${d.activeProfile}`];
  for (const p of d.profiles ?? []) {
    const marker = p.isActive ? '*' : ' ';
    const status = p.enabled ? '' : ' [disabled]';
    const model = p.model ? ` model=${p.model}` : '';
    lines.push(`  ${marker} ${p.name} (${p.kind})${model}${status}`);
  }
  return lines.join('\n');
}

/**
 * @param {import('../src/contracts/schemas.js').ResponseEnvelope} env
 */
function formatRunText(env) {
  const d = /** @type {any} */ (env.data);
  if (env.code !== RESPONSE_CODES.OK) {
    const ctx = d?.runId ? ` run=${d.runId} call=${d.callId}` : '';
    const extra = d?.stderrSummary ? `\n${d.stderrSummary}` : '';
    return `[${env.code}] ${env.message}${ctx}${extra}`;
  }
  const parts = [
    `[${env.code}] ok run=${d.runId} call=${d.callId} profile=${d.profileName}${d.model ? ` model=${d.model}` : ''} duration=${d.durationMs}ms`,
  ];
  if (d.outputText !== null && d.outputText !== undefined) {
    parts.push(d.outputText);
  }
  if (d.logPath) {
    parts.push(`Log: ${d.logPath}`);
  }
  return parts.join('\n');
}

/**
 * Handle `ddo-swarm config <action>`.
 * @param {string[]} rest
 * @returns {Promise<0 | 1 | 2>}
 */
async function handleConfig(rest) {
  const asJsonRaw = rest.includes('--json');
  const boolFlags = new Set(['force', 'sandbox', 'disable-slash-commands', 'no-server', 'disabled', 'activate', 'json', 'help']);
  const arrayFlags = new Set(['extra-arg']);
  let parsed;
  try {
    parsed = parseArgs(rest, boolFlags, arrayFlags);
  } catch (err) {
    const e = /** @type {any} */ (err);
    return emit(
      createEnvelope(e.code ?? RESPONSE_CODES.CLI_USAGE_ERROR, e.message ?? 'invalid arguments', null),
      asJsonRaw,
      formatConfigText
    );
  }

  const { positionals, flags } = parsed;
  const asJson = Boolean(flags.json);
  if (flags.help || positionals.length === 0) {
    return emit(
      createEnvelope(RESPONSE_CODES.CLI_USAGE_ERROR, USAGE_TEXT.trim(), null),
      asJson,
      (e) => e.message
    );
  }

  const [action, name] = positionals;
  if (action === 'init') {
    return emit(initConfig({ force: Boolean(flags.force) }), asJson, formatConfigText);
  }
  if (action === 'list') {
    return emit(listProfiles({ configPath: flags.config ?? null }), asJson, formatConfigText);
  }
  if (action === 'use') {
    if (!name) {
      return emit(
        createEnvelope(RESPONSE_CODES.CLI_USAGE_ERROR, 'config use requires <name>', null),
        asJson,
        formatConfigText
      );
    }
    return emit(useProfile(name), asJson, formatConfigText);
  }
  if (action === 'remove') {
    if (!name) {
      return emit(
        createEnvelope(RESPONSE_CODES.CLI_USAGE_ERROR, 'config remove requires <name>', null),
        asJson,
        formatConfigText
      );
    }
    return emit(removeProfile(name), asJson, formatConfigText);
  }
  if (action === 'set') {
    if (!name) {
      return emit(
        createEnvelope(RESPONSE_CODES.CLI_USAGE_ERROR, 'config set requires <name>', null),
        asJson,
        formatConfigText
      );
    }
    /** @type {Record<string, unknown>} */
    const patchOptions = {};
    if (flags.effort !== undefined) patchOptions.effort = flags.effort;
    if (flags.mode !== undefined) patchOptions.mode = flags.mode;
    if (flags.sandbox) patchOptions.sandbox = true;
    if (flags['disable-slash-commands']) patchOptions.disableSlashCommands = true;
    if (flags['no-server']) patchOptions.noServer = true;
    if (flags['extra-arg'] !== undefined) patchOptions.extraArgs = flags['extra-arg'];

    let timeoutMs;
    try {
      if (flags.timeout !== undefined) timeoutMs = parsePositiveInt('--timeout', flags.timeout);
    } catch (err) {
      const e = /** @type {any} */ (err);
      return emit(createEnvelope(e.code, e.message, null), asJson, formatConfigText);
    }

    /** @type {any} */
    const patch = {
      activate: Boolean(flags.activate),
    };
    if (flags.kind !== undefined) patch.kind = flags.kind;
    if (flags.command !== undefined) patch.command = flags.command;
    if (flags.model !== undefined) patch.model = flags.model;
    if (timeoutMs !== undefined) patch.timeoutMs = timeoutMs;
    if (flags.disabled) patch.enabled = false;
    if (Object.keys(patchOptions).length > 0) patch.options = patchOptions;

    return emit(setProfile(name, patch), asJson, formatConfigText);
  }

  return emit(
    createEnvelope(RESPONSE_CODES.CLI_USAGE_ERROR, `unknown config action: ${action}`, null),
    asJson,
    formatConfigText
  );
}

/**
 * Handle `ddo-swarm run`.
 * @param {string[]} rest
 * @returns {Promise<0 | 1 | 2>}
 */
async function handleRun(rest) {
  const asJsonRaw = rest.includes('--json');
  const boolFlags = new Set(['json', 'help']);
  const arrayFlags = new Set(['context-file']);
  let parsed;
  try {
    parsed = parseArgs(rest, boolFlags, arrayFlags);
  } catch (err) {
    const e = /** @type {any} */ (err);
    return emit(
      createEnvelope(e.code ?? RESPONSE_CODES.CLI_USAGE_ERROR, e.message ?? 'invalid arguments', null),
      asJsonRaw,
      formatRunText
    );
  }

  const { flags } = parsed;
  const asJson = Boolean(flags.json);
  if (flags.help) {
    return emit(createEnvelope(RESPONSE_CODES.OK, USAGE_TEXT.trim(), null), asJson, (e) => e.message);
  }

  const inputSources = [
    flags.input !== undefined,
    flags['prompt-file'] !== undefined,
    flags.prompt !== undefined,
  ].filter(Boolean).length;

  if (inputSources !== 1) {
    return emit(
      createEnvelope(
        RESPONSE_CODES.CLI_USAGE_ERROR,
        'provide exactly one of --input, --prompt-file, or --prompt',
        null
      ),
      asJson,
      formatRunText
    );
  }

  let timeoutOverride = null;
  let attempt = 1;
  try {
    if (flags.timeout !== undefined) timeoutOverride = parsePositiveInt('--timeout', flags.timeout);
    if (flags.attempt !== undefined) attempt = parsePositiveInt('--attempt', flags.attempt);
  } catch (err) {
    const e = /** @type {any} */ (err);
    return emit(createEnvelope(e.code, e.message, null), asJson, formatRunText);
  }

  /** @type {Record<string, any>} */
  let taskObj = {};
  if (flags.input !== undefined) {
    let rawJsonText = '';
    if (flags.input === '-') {
      rawJsonText = await readStdinText();
    } else {
      const inputPath = path.resolve(flags.input);
      if (!fs.existsSync(inputPath)) {
        return emit(
          createEnvelope(RESPONSE_CODES.FILE_NOT_FOUND, `input file not found: ${inputPath}`, {
            path: inputPath,
          }),
          asJson,
          formatRunText
        );
      }
      rawJsonText = fs.readFileSync(inputPath, 'utf8');
    }
    try {
      const decoded = JSON.parse(rawJsonText);
      if (!isPlainObject(decoded)) {
        return emit(
          createEnvelope(RESPONSE_CODES.INVALID_REQUEST, '--input JSON must be an object', null),
          asJson,
          formatRunText
        );
      }
      taskObj = decoded;
    } catch (err) {
      return emit(
        createEnvelope(RESPONSE_CODES.INVALID_REQUEST, 'failed to parse --input JSON', {
          reason: err instanceof Error ? err.message : String(err),
        }),
        asJson,
        formatRunText
      );
    }
  } else if (flags['prompt-file'] !== undefined) {
    const promptPath = path.resolve(flags['prompt-file']);
    if (!fs.existsSync(promptPath)) {
      return emit(
        createEnvelope(RESPONSE_CODES.FILE_NOT_FOUND, `prompt file not found: ${promptPath}`, {
          path: promptPath,
        }),
        asJson,
        formatRunText
      );
    }
    taskObj = { input: { prompt: fs.readFileSync(promptPath, 'utf8') } };
  } else {
    taskObj = { input: { prompt: flags.prompt } };
  }

  const loaded = loadConfig({
    configPath: flags.config ?? null,
    logDirOverride: flags['log-dir'] ?? null,
    timeoutOverride: null,
  });
  if (loaded.code !== RESPONSE_CODES.OK || !loaded.data) {
    return emit(loaded, asJson, formatRunText);
  }
  const { config } = /** @type {any} */ (loaded.data);

  const taskInput = isPlainObject(taskObj.input) ? taskObj.input : {};
  const mergedContextFiles = [
    ...(Array.isArray(taskInput.contextFiles) ? taskInput.contextFiles : []),
    ...(Array.isArray(flags['context-file']) ? flags['context-file'] : []),
  ];

  const env = await runOnce({
    config,
    runId: flags['run-id'] ?? taskObj.runId ?? null,
    callId: flags['call-id'] ?? taskObj.callId ?? null,
    parentCallId: flags['parent-call-id'] ?? taskObj.parentCallId ?? null,
    attempt: flags.attempt !== undefined ? attempt : (taskObj.attempt ?? 1),
    profileName: flags.profile ?? taskObj.profileName ?? null,
    model: flags.model ?? taskObj.model ?? null,
    sessionId: flags['session-id'] ?? taskObj.sessionId ?? null,
    cwd: flags.cwd ?? taskObj.cwd ?? process.cwd(),
    timeoutMs: timeoutOverride ?? taskObj.timeoutMs ?? null,
    input: {
      prompt: taskInput.prompt ?? taskObj.prompt,
      systemPrompt: flags['system-prompt'] ?? taskInput.systemPrompt ?? null,
      contextFiles: mergedContextFiles,
      outputSchema: isPlainObject(taskInput.outputSchema) ? taskInput.outputSchema : null,
    },
    metadata: isPlainObject(taskObj.metadata) ? /** @type {any} */ (taskObj.metadata) : {},
  });

  return emit(env, asJson, formatRunText);
}

async function main() {
  const argv = process.argv.slice(2);
  const asJsonRaw = argv.includes('--json');
  try {
    if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
      process.exitCode = emit(
        createEnvelope(RESPONSE_CODES.CLI_USAGE_ERROR, USAGE_TEXT.trim(), null),
        asJsonRaw,
        (e) => e.message
      );
      return;
    }
    const [subcommand, ...rest] = argv;
    if (subcommand === 'config') {
      process.exitCode = await handleConfig(rest);
      return;
    }
    if (subcommand === 'run') {
      process.exitCode = await handleRun(rest);
      return;
    }
    process.exitCode = emit(
      createEnvelope(RESPONSE_CODES.CLI_USAGE_ERROR, `unknown subcommand: ${subcommand}`, null),
      asJsonRaw,
      (e) => `[${e.code}] ${e.message}`
    );
  } catch (err) {
    process.exitCode = emit(
      createEnvelope(RESPONSE_CODES.INTERNAL_ERROR, 'unexpected internal error', {
        reason: err instanceof Error ? err.message : String(err),
      }),
      asJsonRaw,
      (e) => `[${e.code}] ${e.message}`
    );
  }
}

main();
