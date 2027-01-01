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
  getPromptConfig,
  initConfig,
  listProfiles,
  loadConfig,
  removeProfile,
  resetPromptConfig,
  setProfile,
  setPromptConfig,
  unsetPromptTemplate,
  useProfile,
} from '../src/config/store.js';
import { runFlow } from '../src/flow/orchestrator.js';
import { inspectLedger } from '../src/ledger/db.js';
import { runOnce } from '../src/runner/run-once.js';

const USAGE_TEXT = `Usage:
  ddo-swarm run (--input <task.json|-> | --prompt-file <path> | --prompt <text>)
    [--profile <name>] [--model <model>] [--config <path>]
    [--run-id <id>] [--call-id <id>] [--parent-call-id <id>]
    [--session-id <id>] [--attempt <n>] [--system-prompt <text>]
    [--context-file <path>...] [--cwd <dir>] [--log-dir <dir>]
    [--timeout <ms>] [--json]

  ddo-swarm flow (--goal <text> | --spec <flow.json|->)
    [--resume <runId>] [--reset-to-best] [--guidance <text>]
    [--lead-profile <name>] [--lead-model <model>] [--no-lead-replan]
    [--reviewer-profile <name>] [--reviewer-model <model>]
    [--profile <name>] [--model <model>] [--cwd <dir>] [--config <path>]
    [--log-dir <dir>] [--ledger <path>] [--max-steps <n>] [--timebox <ms>]
    [--strategy ratchet|window] [--window-size <n>]
    [--max-recovery <n>] [--fallback-profile <name>...] [--no-snapshot]
    [--json]

  ddo-swarm inspect [<runId|spanId>] [--ledger <path>] [--json]

  ddo-swarm config init [--force] [--json]
  ddo-swarm config list [--config <path>] [--json]
  ddo-swarm config use <name> [--json]
  ddo-swarm config set <name> --kind agy-cli|stub
    [--command <cmd>] [--model <model>] [--effort <level>] [--mode <mode>]
    [--sandbox] [--disable-slash-commands] [--no-server]
    [--extra-arg <arg>...] [--timeout <ms>] [--disabled] [--activate] [--json]
  ddo-swarm config remove <name> [--json]
  ddo-swarm config prompts [list] [--config <path>] [--json]
  ddo-swarm config prompts set [--locale <locale>] [--file <path> | --clear-file]
    [--key <templateKey> --value <text>] [--json]
  ddo-swarm config prompts unset <templateKey> [--json]
  ddo-swarm config prompts reset [--json]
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
 * Parse a non-negative integer flag value.
 * @param {string} flag
 * @param {string} raw
 * @returns {number}
 */
function parseNonNegativeInt(flag, raw) {
  if (!/^\d+$/.test(raw)) {
    throw { code: RESPONSE_CODES.CLI_USAGE_ERROR, message: `${flag} must be a non-negative integer` };
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0) {
    throw { code: RESPONSE_CODES.CLI_USAGE_ERROR, message: `${flag} must be a non-negative integer` };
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
  if (d.prompts) {
    const fileInfo = d.prompts.templateFile ? ` file=${d.prompts.templateFile}` : '';
    lines.push(
      `Prompts: locale=${d.prompts.locale} overrides=${d.prompts.overrideCount}${fileInfo}`
    );
  }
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
function formatPromptsConfigText(env) {
  if (env.code !== RESPONSE_CODES.OK || !env.data) {
    const detail = env.data ? ` ${JSON.stringify(env.data)}` : '';
    return `[${env.code}] ${env.message}${detail}`;
  }
  const d = /** @type {any} */ (env.data);
  const lines = [
    `Config (${d.source}): ${d.configPath}`,
    `Prompt locale: ${d.locale} (supported: ${(d.supportedLocales ?? []).join(', ')})`,
    `Template file: ${d.templateFile ?? '(none)'}${d.resolvedTemplateFile && d.resolvedTemplateFile !== d.templateFile ? ` -> ${d.resolvedTemplateFile}` : ''}`,
    `Templates (${(d.templates ?? []).length}):`,
  ];
  for (const item of d.templates ?? []) {
    const preview = String(item.value).replace(/\n/g, '\\n');
    lines.push(`  [${item.source}] ${item.key} = ${preview}`);
  }
  return lines.join('\n');
}

/**
 * Handle `ddo-swarm config prompts <subaction>`.
 * @param {string[]} rest
 * @returns {Promise<0 | 1 | 2>}
 */
async function handleConfigPrompts(rest) {
  const asJsonRaw = rest.includes('--json');
  const boolFlags = new Set(['clear-file', 'json', 'help']);
  let parsed;
  try {
    parsed = parseArgs(rest, boolFlags);
  } catch (err) {
    const e = /** @type {any} */ (err);
    return emit(
      createEnvelope(e.code ?? RESPONSE_CODES.CLI_USAGE_ERROR, e.message ?? 'invalid arguments', null),
      asJsonRaw,
      formatPromptsConfigText
    );
  }

  const { positionals, flags } = parsed;
  const asJson = Boolean(flags.json);
  if (flags.help) {
    return emit(createEnvelope(RESPONSE_CODES.OK, USAGE_TEXT.trim(), null), asJson, (e) => e.message);
  }

  const subaction = positionals[0] ?? 'list';
  if (subaction === 'list') {
    return emit(getPromptConfig({ configPath: flags.config ?? null }), asJson, formatPromptsConfigText);
  }
  if (subaction === 'reset') {
    return emit(resetPromptConfig(), asJson, formatPromptsConfigText);
  }
  if (subaction === 'unset') {
    const key = positionals[1];
    if (!key) {
      return emit(
        createEnvelope(RESPONSE_CODES.CLI_USAGE_ERROR, 'config prompts unset requires <templateKey>', null),
        asJson,
        formatPromptsConfigText
      );
    }
    return emit(unsetPromptTemplate(key), asJson, formatPromptsConfigText);
  }
  if (subaction === 'set') {
    if (flags.file !== undefined && flags['clear-file']) {
      return emit(
        createEnvelope(RESPONSE_CODES.CLI_USAGE_ERROR, '--file and --clear-file are mutually exclusive', null),
        asJson,
        formatPromptsConfigText
      );
    }
    const hasKey = flags.key !== undefined;
    const hasValue = flags.value !== undefined;
    if (hasKey !== hasValue) {
      return emit(
        createEnvelope(RESPONSE_CODES.CLI_USAGE_ERROR, '--key and --value must be provided together', null),
        asJson,
        formatPromptsConfigText
      );
    }
    if (
      flags.locale === undefined &&
      flags.file === undefined &&
      !flags['clear-file'] &&
      !hasKey
    ) {
      return emit(
        createEnvelope(
          RESPONSE_CODES.CLI_USAGE_ERROR,
          'config prompts set requires at least one of --locale, --file, --clear-file, or --key/--value',
          null
        ),
        asJson,
        formatPromptsConfigText
      );
    }
    /** @type {any} */
    const patch = {};
    if (flags.locale !== undefined) patch.locale = flags.locale;
    if (flags.file !== undefined) patch.templateFile = flags.file;
    if (flags['clear-file']) patch.clearFile = true;
    if (hasKey) {
      patch.key = flags.key;
      patch.value = flags.value;
    }
    return emit(setPromptConfig(patch), asJson, formatPromptsConfigText);
  }

  return emit(
    createEnvelope(RESPONSE_CODES.CLI_USAGE_ERROR, `unknown config prompts action: ${subaction}`, null),
    asJson,
    formatPromptsConfigText
  );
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
  if (rest[0] === 'prompts') {
    return handleConfigPrompts(rest.slice(1));
  }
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
  const { config, configPath, source } = /** @type {any} */ (loaded.data);

  const taskInput = isPlainObject(taskObj.input) ? taskObj.input : {};
  const mergedContextFiles = [
    ...(Array.isArray(taskInput.contextFiles) ? taskInput.contextFiles : []),
    ...(Array.isArray(flags['context-file']) ? flags['context-file'] : []),
  ];

  const env = await runOnce({
    config,
    configPath: source === 'builtin-default' ? null : configPath,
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

/**
 * @param {import('../src/contracts/schemas.js').ResponseEnvelope} env
 */
function formatFlowText(env) {
  const d = /** @type {any} */ (env.data);
  if (!d) return `[${env.code}] ${env.message}`;
  if (env.code !== RESPONSE_CODES.OK && !d.runId) {
    return `[${env.code}] ${env.message} ${JSON.stringify(d)}`;
  }
  const lines = [
    `[${env.code}] ${env.message} run=${d.runId} status=${d.status} reason=${d.stopReason ?? '—'} steps=${d.totalSteps ?? 0} kept=${d.keptCount ?? 0} reset=${d.resetCount ?? 0}`,
  ];
  if (d.leadAgent) {
    lines.push(`Lead Agent: ${d.leadAgent.agentName} (${d.leadAgent.agentId})`);
  }
  if (Array.isArray(d.evalDimensions) && d.evalDimensions.length > 0) {
    lines.push(
      `Eval dimensions (${d.evalDimensions.length}): ${d.evalDimensions
        .map((dim) => `${dim.name}[${dim.kind}]`)
        .join(', ')}`
    );
  }
  if (d.bestTreeSha) lines.push(`Best tree: ${d.bestTreeSha.slice(0, 12)}`);
  if (d.bestMetric !== null && d.bestMetric !== undefined) {
    lines.push(`Best metric (${d.metricName ?? 'metric'}): ${d.bestMetric}`);
  }
  if (d.logPath) lines.push(`Log: ${d.logPath}`);
  if (d.ledgerPath) lines.push(`Ledger: ${d.ledgerPath}`);
  return lines.join('\n');
}

/**
 * @param {import('../src/contracts/schemas.js').ResponseEnvelope} env
 */
function formatInspectText(env) {
  if (env.code !== RESPONSE_CODES.OK || !env.data) {
    return `[${env.code}] ${env.message}`;
  }
  const d = /** @type {any} */ (env.data);
  if (d.kind === 'list') {
    const lines = [`Ledger: ${d.ledgerPath}`, `Recent runs (${d.runs.length}):`];
    for (const r of d.runs) {
      lines.push(
        `  ${r.runId}  status=${r.status}(${r.stopReason ?? '—'})  steps=${r.totalSteps}  kept=${r.keptCount}  metric=${r.bestMetric ?? '—'}`
      );
    }
    return lines.join('\n');
  }
  if (d.kind === 'run') {
    const r = d.run;
    const lines = [
      `Run: ${r.runId} (${r.status} / ${r.stopReason ?? '—'}) strategy=${r.strategyMode}`,
      `Repo: ${r.cwd}  tree=${r.initialTreeSha?.slice(0, 8) ?? '—'} -> ${r.bestTreeSha?.slice(0, 8) ?? '—'}`,
      `Stats: steps=${r.totalSteps} kept=${r.keptCount} reset=${r.resetCount} waste=${(r.wasteRatio * 100).toFixed(1)}% bestMetric=${r.bestMetric ?? '—'}`,
    ];
    if (r.leadAgentId) {
      lines.push(`Lead: ${r.leadAgentId}`);
    }
    if (Array.isArray(r.evalDimensions) && r.evalDimensions.length > 0) {
      lines.push(
        `Dimensions (${r.evalDimensions.length}): ${r.evalDimensions
          .map((dim) => `${dim.name}[${dim.kind}]`)
          .join(', ')}`
      );
    }
    for (const s of d.spans ?? []) {
      const roleTag = s.agentName ? ` agent=${s.agentName}(${s.agentRole ?? 'worker'})` : '';
      lines.push(
        `  #${s.stepIndex} ${s.spanId} (parent=${s.parentSpanId ?? 'root'})${roleTag} [${s.branchOutcome}] ${s.verdictClass} metric=${s.metricValue ?? '—'} ${s.durationMs}ms`
      );
    }
    return lines.join('\n');
  }
  const s = d.span;
  const lines = [
    `Span: ${s.spanId} (run=${s.runId} step=#${s.stepIndex} parent=${s.parentSpanId ?? 'root'})`,
    `Flow: ${s.flowId} call=${s.callId} profile=${s.profileName}${s.model ? ` model=${s.model}` : ''}`,
  ];
  if (s.agentId || s.agentName) {
    lines.push(
      `Agent: ${s.agentName ?? s.agentId} (${s.agentId ?? '—'} / ${s.agentRole ?? 'worker'})${s.assignedBy ? ` assignedBy=${s.assignedBy}` : ''}`
    );
  }
  lines.push(
    `Tree: ${s.preTreeSha ?? '—'} -> ${s.postTreeSha ?? '—'}`,
    `Verdict: ${s.verdictClass} -> ${s.branchOutcome} metric=${s.metricValue ?? '—'} delta=${s.metricDelta ?? '—'}`,
    `Summary: ${s.summary ?? '—'}`
  );
  if (Array.isArray(s.evalResults) && s.evalResults.length > 0) {
    lines.push('Dimensions:');
    for (const dr of s.evalResults) {
      lines.push(`  - ${dr.name} [${dr.kind}]: ${dr.status}${dr.summary ? ` (${dr.summary})` : ''}`);
    }
  }
  return lines.join('\n');
}

/**
 * Handle `ddo-swarm flow`.
 * @param {string[]} rest
 * @returns {Promise<0 | 1 | 2>}
 */
async function handleFlow(rest) {
  const asJsonRaw = rest.includes('--json');
  const boolFlags = new Set(['no-snapshot', 'reset-to-best', 'no-lead-replan', 'json', 'help']);
  const arrayFlags = new Set(['fallback-profile']);
  let parsed;
  try {
    parsed = parseArgs(rest, boolFlags, arrayFlags);
  } catch (err) {
    const e = /** @type {any} */ (err);
    return emit(
      createEnvelope(e.code ?? RESPONSE_CODES.CLI_USAGE_ERROR, e.message ?? 'invalid arguments', null),
      asJsonRaw,
      formatFlowText
    );
  }

  const { flags } = parsed;
  const asJson = Boolean(flags.json);
  if (flags.help) {
    return emit(createEnvelope(RESPONSE_CODES.OK, USAGE_TEXT.trim(), null), asJson, (e) => e.message);
  }
  if (flags.spec === undefined && flags.goal === undefined) {
    return emit(
      createEnvelope(
        RESPONSE_CODES.CLI_USAGE_ERROR,
        'flow requires --spec <flow.json|-> or --goal <text>',
        null
      ),
      asJson,
      formatFlowText
    );
  }

  /** @type {Record<string, any>} */
  let specObj = {};
  if (flags.spec !== undefined) {
    let rawSpecText = '';
    if (flags.spec === '-') {
      rawSpecText = await readStdinText();
    } else {
      const specPath = path.resolve(flags.spec);
      if (!fs.existsSync(specPath)) {
        return emit(
          createEnvelope(RESPONSE_CODES.FILE_NOT_FOUND, `spec file not found: ${specPath}`, {
            path: specPath,
          }),
          asJson,
          formatFlowText
        );
      }
      rawSpecText = fs.readFileSync(specPath, 'utf8');
    }

    try {
      const decoded = JSON.parse(rawSpecText);
      if (!isPlainObject(decoded)) {
        return emit(
          createEnvelope(RESPONSE_CODES.INVALID_REQUEST, '--spec JSON must be an object', null),
          asJson,
          formatFlowText
        );
      }
      specObj = decoded;
    } catch (err) {
      return emit(
        createEnvelope(RESPONSE_CODES.INVALID_REQUEST, 'failed to parse --spec JSON', {
          reason: err instanceof Error ? err.message : String(err),
        }),
        asJson,
        formatFlowText
      );
    }
  }

  const hasInvalidRawStrategy =
    specObj.strategy !== undefined && !isPlainObject(specObj.strategy);
  /** @type {any} */
  const strategyPatch = hasInvalidRawStrategy
    ? specObj.strategy
    : isPlainObject(specObj.strategy)
      ? { ...specObj.strategy }
      : {};
  try {
    if (!hasInvalidRawStrategy) {
      if (flags['max-steps'] !== undefined) {
        strategyPatch.maxSteps = parsePositiveInt('--max-steps', flags['max-steps']);
      }
      if (flags.timebox !== undefined) {
        strategyPatch.timeboxMs = parsePositiveInt('--timebox', flags.timebox);
      }
      if (flags['window-size'] !== undefined) {
        strategyPatch.windowSize = parsePositiveInt('--window-size', flags['window-size']);
      }
      if (flags['max-recovery'] !== undefined) {
        strategyPatch.maxRecoveryAttempts = parseNonNegativeInt(
          '--max-recovery',
          flags['max-recovery']
        );
      }
      if (flags['fallback-profile'] !== undefined) {
        strategyPatch.fallbackProfiles = flags['fallback-profile'];
      }
      if (flags.strategy !== undefined) strategyPatch.mode = flags.strategy;
    }
  } catch (err) {
    const e = /** @type {any} */ (err);
    return emit(createEnvelope(e.code, e.message, null), asJson, formatFlowText);
  }

  const loaded = loadConfig({
    configPath: flags.config ?? null,
    logDirOverride: flags['log-dir'] ?? null,
    timeoutOverride: null,
  });
  if (loaded.code !== RESPONSE_CODES.OK || !loaded.data) {
    return emit(loaded, asJson, formatFlowText);
  }
  const { config, configPath, source } = /** @type {any} */ (loaded.data);

  const effectiveResumeId = flags.resume ?? specObj.resumeRunId ?? null;
  const effectiveCwd =
    flags.cwd !== undefined
      ? flags.cwd
      : specObj.cwd !== undefined
        ? specObj.cwd
        : effectiveResumeId
          ? undefined
          : process.cwd();

  const hasLeadOverrides =
    flags['lead-profile'] !== undefined ||
    flags['lead-model'] !== undefined ||
    Boolean(flags['no-lead-replan']);
  const leadPatch = hasLeadOverrides
    ? {
        ...(isPlainObject(specObj.lead) ? specObj.lead : {}),
        ...(flags['lead-profile'] !== undefined ? { profileName: flags['lead-profile'] } : {}),
        ...(flags['lead-model'] !== undefined ? { model: flags['lead-model'] } : {}),
        ...(flags['no-lead-replan'] ? { replanOnWatchdog: false } : {}),
      }
    : specObj.lead;

  const hasReviewerOverrides =
    flags['reviewer-profile'] !== undefined || flags['reviewer-model'] !== undefined;
  const reviewerPatch = hasReviewerOverrides
    ? {
        ...(isPlainObject(specObj.reviewer) ? specObj.reviewer : {}),
        ...(flags['reviewer-profile'] !== undefined
          ? { profileName: flags['reviewer-profile'] }
          : {}),
        ...(flags['reviewer-model'] !== undefined ? { model: flags['reviewer-model'] } : {}),
      }
    : specObj.reviewer;

  const flowRequest = {
    ...specObj,
    ...(flags.goal !== undefined ? { goal: flags.goal } : {}),
    ...(leadPatch !== undefined ? { lead: leadPatch } : {}),
    ...(reviewerPatch !== undefined ? { reviewer: reviewerPatch } : {}),
    ...(effectiveResumeId ? { resumeRunId: effectiveResumeId } : {}),
    ...(flags['reset-to-best'] ? { resetToBest: true } : {}),
    ...(flags.guidance !== undefined ? { resumeGuidance: flags.guidance } : {}),
    cwd: effectiveCwd,
    profileName: flags.profile ?? specObj.profileName ?? null,
    model: flags.model ?? specObj.model ?? null,
    strategy: strategyPatch,
    enableSnapshot: flags['no-snapshot'] ? false : (specObj.enableSnapshot ?? true),
  };

  const env = await runFlow({
    config,
    configPath: source === 'builtin-default' ? null : configPath,
    request: /** @type {any} */ (flowRequest),
    ledgerPath: flags.ledger ?? null,
  });

  return emit(env, asJson, formatFlowText);
}

/**
 * Handle `ddo-swarm inspect [id]`.
 * @param {string[]} rest
 * @returns {Promise<0 | 1 | 2>}
 */
async function handleInspect(rest) {
  const asJsonRaw = rest.includes('--json');
  const boolFlags = new Set(['json', 'help']);
  let parsed;
  try {
    parsed = parseArgs(rest, boolFlags);
  } catch (err) {
    const e = /** @type {any} */ (err);
    return emit(
      createEnvelope(e.code ?? RESPONSE_CODES.CLI_USAGE_ERROR, e.message ?? 'invalid arguments', null),
      asJsonRaw,
      formatInspectText
    );
  }
  const { positionals, flags } = parsed;
  const asJson = Boolean(flags.json);
  if (flags.help) {
    return emit(createEnvelope(RESPONSE_CODES.OK, USAGE_TEXT.trim(), null), asJson, (e) => e.message);
  }

  const env = inspectLedger(positionals[0] ?? null, {
    ledgerPath: flags.ledger ?? null,
  });
  return emit(env, asJson, formatInspectText);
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
    if (subcommand === 'flow') {
      process.exitCode = await handleFlow(rest);
      return;
    }
    if (subcommand === 'inspect') {
      process.exitCode = await handleInspect(rest);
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
