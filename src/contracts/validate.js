import path from 'node:path';
import {
  AGENT_ROLES,
  AGY_EFFORTS,
  AGY_MODES,
  AGY_OPTION_KEYS,
  BUILTIN_DRIVER_KINDS,
  EVAL_DIMENSION_KINDS,
  INVOKE_EVENT_TYPES,
  LEAD_PLAN_MODES,
  LOG_EVENTS,
  METRIC_DIRECTIONS,
  METRIC_KINDS,
  PROMPT_CONFIG_KEYS,
  PROMPT_TEMPLATE_KEY_SET,
  RESPONSE_CODES,
  SCHEMA_VERSION,
  STRATEGY_MODES,
  SUPPORTED_PROMPT_LOCALES,
  USAGE_KEYS,
  VALID_RESPONSE_CODE_SET,
} from './schemas.js';

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
function isPositiveInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
function isNonNegativeInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isIsoTimestamp(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

/**
 * @param {unknown} value
 * @param {string} prefix
 * @param {string[]} errors
 */
function validateMetadata(value, prefix, errors) {
  if (!isPlainObject(value)) {
    errors.push(`${prefix} must be a plain object`);
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    const ok =
      v === null ||
      typeof v === 'string' ||
      typeof v === 'boolean' ||
      (typeof v === 'number' && Number.isFinite(v));
    if (!ok) {
      errors.push(`${prefix}.${k} must be string, number, boolean, or null`);
    }
  }
}

/**
 * @param {unknown} value
 * @param {string} prefix
 * @param {string[]} errors
 */
function validateUsage(value, prefix, errors) {
  if (value === null) return;
  if (!isPlainObject(value)) {
    errors.push(`${prefix} must be an object or null`);
    return;
  }
  for (const key of USAGE_KEYS) {
    const v = value[key];
    if (v !== null && !isNonNegativeInt(v)) {
      errors.push(`${prefix}.${key} must be a non-negative integer or null`);
    }
  }
}

/**
 * @param {unknown} value
 * @param {string} prefix
 * @param {string[]} errors
 */
function validateAgyOptions(value, prefix, errors) {
  if (!isPlainObject(value)) {
    errors.push(`${prefix} must be a plain object`);
    return;
  }
  for (const key of Object.keys(value)) {
    if (!AGY_OPTION_KEYS.has(key)) {
      errors.push(`${prefix}.${key} is not a supported agy-cli option`);
    }
  }
  if (
    value.effort !== undefined &&
    value.effort !== null &&
    !AGY_EFFORTS.includes(/** @type {any} */ (value.effort))
  ) {
    errors.push(`${prefix}.effort must be one of ${AGY_EFFORTS.join('|')} or null`);
  }
  if (
    value.mode !== undefined &&
    value.mode !== null &&
    !AGY_MODES.includes(/** @type {any} */ (value.mode))
  ) {
    errors.push(`${prefix}.mode must be one of ${AGY_MODES.join('|')} or null`);
  }
  for (const flag of ['sandbox', 'disableSlashCommands', 'noServer']) {
    if (value[flag] !== undefined && typeof value[flag] !== 'boolean') {
      errors.push(`${prefix}.${flag} must be a boolean`);
    }
  }
  if (value.extraArgs !== undefined) {
    if (!Array.isArray(value.extraArgs) || value.extraArgs.some((x) => typeof x !== 'string')) {
      errors.push(`${prefix}.extraArgs must be an array of strings`);
    }
  }
}

/**
 * Validate a 5-digit ResponseEnvelope.
 * @param {unknown} value
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateResponseEnvelope(value) {
  /** @type {string[]} */
  const errors = [];
  if (!isPlainObject(value)) {
    return { valid: false, errors: ['envelope must be a plain object'] };
  }
  if (typeof value.code !== 'number' || !Number.isInteger(value.code) || !VALID_RESPONSE_CODE_SET.has(value.code)) {
    errors.push('code must be a valid 5-digit RESPONSE_CODES integer');
  }
  if (!isNonEmptyString(value.message)) {
    errors.push('message must be a non-empty string');
  }
  if (value.data !== null && !isPlainObject(value.data)) {
    errors.push('data must be a plain object or null');
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Validate a single ProfileConfig entry.
 * @param {unknown} value
 * @param {{ prefix?: string, knownKinds?: Iterable<string> }} [opts]
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateProfileConfig(value, opts = {}) {
  const prefix = opts.prefix ?? 'profile';
  const kindSet = new Set(opts.knownKinds ?? BUILTIN_DRIVER_KINDS);
  /** @type {string[]} */
  const errors = [];

  if (!isPlainObject(value)) {
    return { valid: false, errors: [`${prefix} must be a plain object`] };
  }
  if (!isNonEmptyString(value.kind) || !kindSet.has(value.kind)) {
    errors.push(`${prefix}.kind must be one of ${[...kindSet].join('|')}`);
  }
  if (value.command !== null && value.command !== undefined && !isNonEmptyString(value.command)) {
    errors.push(`${prefix}.command must be a non-empty string or null`);
  }
  if (value.model !== null && value.model !== undefined && !isNonEmptyString(value.model)) {
    errors.push(`${prefix}.model must be a non-empty string or null`);
  }
  if (value.timeoutMs !== null && value.timeoutMs !== undefined && !isPositiveInt(value.timeoutMs)) {
    errors.push(`${prefix}.timeoutMs must be a positive integer or null`);
  }
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') {
    errors.push(`${prefix}.enabled must be a boolean`);
  }
  if (value.options !== undefined) {
    if (!isPlainObject(value.options)) {
      errors.push(`${prefix}.options must be a plain object`);
    } else if (value.kind === 'agy-cli') {
      validateAgyOptions(value.options, `${prefix}.options`, errors);
    }
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Validate a map of Prompt template key -> non-empty template string.
 * @param {unknown} value
 * @param {string} [prefix]
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validatePromptTemplatesMap(value, prefix = 'prompts.templates') {
  /** @type {string[]} */
  const errors = [];
  if (!isPlainObject(value)) {
    return { valid: false, errors: [`${prefix} must be a plain object`] };
  }
  for (const [key, tpl] of Object.entries(value)) {
    if (!PROMPT_TEMPLATE_KEY_SET.has(key)) {
      errors.push(`${prefix}.${key} is not a supported prompt template key`);
      continue;
    }
    if (!isNonEmptyString(tpl)) {
      errors.push(`${prefix}.${key} must be a non-empty string`);
    }
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Validate PromptsConfig (used by SwarmConfig.prompts and FlowRunRequest.prompts).
 * @param {unknown} value
 * @param {string} [prefix]
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validatePromptsConfig(value, prefix = 'prompts') {
  /** @type {string[]} */
  const errors = [];
  if (!isPlainObject(value)) {
    return { valid: false, errors: [`${prefix} must be a plain object`] };
  }
  for (const key of Object.keys(value)) {
    if (!PROMPT_CONFIG_KEYS.has(key)) {
      errors.push(`${prefix}.${key} is not a supported prompts config key`);
    }
  }
  if (value.locale !== undefined) {
    if (!isNonEmptyString(value.locale) || !SUPPORTED_PROMPT_LOCALES.includes(/** @type {any} */ (value.locale))) {
      errors.push(
        `${prefix}.locale must be one of ${SUPPORTED_PROMPT_LOCALES.join('|')} (multi-language packs planned for 1.0.0)`
      );
    }
  }
  if (
    value.templateFile !== undefined &&
    value.templateFile !== null &&
    !isNonEmptyString(value.templateFile)
  ) {
    errors.push(`${prefix}.templateFile must be a non-empty string or null`);
  }
  if (value.templates !== undefined) {
    const mapRes = validatePromptTemplatesMap(value.templates, `${prefix}.templates`);
    errors.push(...mapRes.errors);
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Validate SwarmConfig JSON.
 * @param {unknown} value
 * @param {{ knownKinds?: Iterable<string> }} [opts]
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateSwarmConfig(value, opts = {}) {
  /** @type {string[]} */
  const errors = [];
  if (!isPlainObject(value)) {
    return { valid: false, errors: ['config must be a plain object'] };
  }
  if (value.schemaVersion !== SCHEMA_VERSION) {
    errors.push(`schemaVersion must be "${SCHEMA_VERSION}"`);
  }
  if (!isNonEmptyString(value.activeProfile)) {
    errors.push('activeProfile must be a non-empty string');
  }
  if (value.logDir !== undefined && !isNonEmptyString(value.logDir)) {
    errors.push('logDir must be a non-empty string');
  }
  if (value.defaultTimeoutMs !== undefined && !isPositiveInt(value.defaultTimeoutMs)) {
    errors.push('defaultTimeoutMs must be a positive integer');
  }
  if (!isPlainObject(value.profiles) || Object.keys(value.profiles).length === 0) {
    errors.push('profiles must be a non-empty plain object');
  } else {
    for (const [name, profile] of Object.entries(value.profiles)) {
      if (!SAFE_ID_RE.test(name)) {
        errors.push(`profiles.${name} contains unsafe characters`);
      }
      const res = validateProfileConfig(profile, {
        prefix: `profiles.${name}`,
        knownKinds: opts.knownKinds,
      });
      errors.push(...res.errors);
    }
    if (isNonEmptyString(value.activeProfile)) {
      const active = value.profiles[value.activeProfile];
      if (!active) {
        errors.push(`activeProfile "${value.activeProfile}" not found in profiles`);
      } else if (isPlainObject(active) && active.enabled === false) {
        errors.push(`activeProfile "${value.activeProfile}" cannot be disabled`);
      }
    }
  }
  if (value.prompts !== undefined) {
    const promptRes = validatePromptsConfig(value.prompts, 'prompts');
    errors.push(...promptRes.errors);
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Validate InvokeRequest (Layer 1 input contract).
 * @param {unknown} value
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateInvokeRequest(value) {
  /** @type {string[]} */
  const errors = [];
  if (!isPlainObject(value)) {
    return { valid: false, errors: ['request must be a plain object'] };
  }
  if (!isNonEmptyString(value.runId)) errors.push('runId must be a non-empty string');
  if (!isNonEmptyString(value.callId)) errors.push('callId must be a non-empty string');
  if (value.parentCallId !== null && value.parentCallId !== undefined && !isNonEmptyString(value.parentCallId)) {
    errors.push('parentCallId must be a non-empty string or null');
  }
  if (value.attempt !== undefined && !isPositiveInt(value.attempt)) {
    errors.push('attempt must be a positive integer');
  }
  if (!isNonEmptyString(value.profileName)) errors.push('profileName must be a non-empty string');
  if (value.model !== null && value.model !== undefined && !isNonEmptyString(value.model)) {
    errors.push('model must be a non-empty string or null');
  }
  if (value.sessionId !== null && value.sessionId !== undefined && !isNonEmptyString(value.sessionId)) {
    errors.push('sessionId must be a non-empty string or null');
  }
  if (!isNonEmptyString(value.cwd) || !path.isAbsolute(value.cwd)) {
    errors.push('cwd must be an absolute directory path');
  }
  if (!isPositiveInt(value.timeoutMs)) errors.push('timeoutMs must be a positive integer');

  if (!isPlainObject(value.input)) {
    errors.push('input must be a plain object');
  } else {
    if (!isNonEmptyString(value.input.prompt)) {
      errors.push('input.prompt must be a non-empty string');
    }
    if (
      value.input.systemPrompt !== null &&
      value.input.systemPrompt !== undefined &&
      !isNonEmptyString(value.input.systemPrompt)
    ) {
      errors.push('input.systemPrompt must be a non-empty string or null');
    }
    if (value.input.contextFiles !== undefined) {
      if (
        !Array.isArray(value.input.contextFiles) ||
        value.input.contextFiles.some((f) => !isNonEmptyString(f))
      ) {
        errors.push('input.contextFiles must be an array of non-empty strings');
      }
    }
    if (
      value.input.outputSchema !== null &&
      value.input.outputSchema !== undefined &&
      !isPlainObject(value.input.outputSchema)
    ) {
      errors.push('input.outputSchema must be a plain object or null');
    }
  }

  if (value.metadata !== undefined) {
    validateMetadata(value.metadata, 'metadata', errors);
  }
  if (
    value.signal !== null &&
    value.signal !== undefined &&
    !(typeof AbortSignal !== 'undefined' && value.signal instanceof AbortSignal)
  ) {
    errors.push('signal must be an AbortSignal or null');
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Validate InvokeEvent (Layer 1 streaming event).
 * @param {unknown} value
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateInvokeEvent(value) {
  /** @type {string[]} */
  const errors = [];
  if (!isPlainObject(value)) {
    return { valid: false, errors: ['event must be a plain object'] };
  }
  if (!isNonEmptyString(value.runId)) errors.push('runId must be a non-empty string');
  if (!isNonEmptyString(value.callId)) errors.push('callId must be a non-empty string');
  if (!isPositiveInt(value.eventSeq)) errors.push('eventSeq must be a positive integer');
  if (!INVOKE_EVENT_TYPES.includes(/** @type {any} */ (value.type))) {
    errors.push(`type must be one of ${INVOKE_EVENT_TYPES.join('|')}`);
  }
  if (!isIsoTimestamp(value.timestamp)) errors.push('timestamp must be a valid ISO-8601 string');
  if (value.text !== null && typeof value.text !== 'string') {
    errors.push('text must be a string or null');
  }
  if (value.raw !== null && typeof value.raw !== 'string' && !isPlainObject(value.raw)) {
    errors.push('raw must be a plain object, string, or null');
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Validate InvokeResultData (ResponseEnvelope.data payload for invocations).
 * @param {unknown} value
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateInvokeResultData(value) {
  /** @type {string[]} */
  const errors = [];
  if (!isPlainObject(value)) {
    return { valid: false, errors: ['result data must be a plain object'] };
  }
  if (!isNonEmptyString(value.runId)) errors.push('runId must be a non-empty string');
  if (!isNonEmptyString(value.callId)) errors.push('callId must be a non-empty string');
  if (value.parentCallId !== null && !isNonEmptyString(value.parentCallId)) {
    errors.push('parentCallId must be a non-empty string or null');
  }
  if (!isPositiveInt(value.attempt)) errors.push('attempt must be a positive integer');
  if (!isNonEmptyString(value.profileName)) errors.push('profileName must be a non-empty string');
  if (!isNonEmptyString(value.driverKind)) errors.push('driverKind must be a non-empty string');
  if (value.model !== null && !isNonEmptyString(value.model)) {
    errors.push('model must be a non-empty string or null');
  }
  if (value.sessionId !== null && !isNonEmptyString(value.sessionId)) {
    errors.push('sessionId must be a non-empty string or null');
  }
  if (value.exitCode !== null && (typeof value.exitCode !== 'number' || !Number.isInteger(value.exitCode))) {
    errors.push('exitCode must be an integer or null');
  }
  if (!isNonNegativeInt(value.durationMs)) errors.push('durationMs must be a non-negative integer');
  if (value.outputText !== null && typeof value.outputText !== 'string') {
    errors.push('outputText must be a string or null');
  }
  if (!('structuredOutput' in value)) {
    errors.push('structuredOutput key is required (use null when absent)');
  }
  validateUsage(value.usage, 'usage', errors);
  if (value.stderrSummary !== null && typeof value.stderrSummary !== 'string') {
    errors.push('stderrSummary must be a string or null');
  }
  validateMetadata(value.metadata, 'metadata', errors);
  return { valid: errors.length === 0, errors };
}

/**
 * Validate a single LogRecord line in events.jsonl.
 * @param {unknown} value
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateLogRecord(value) {
  /** @type {string[]} */
  const errors = [];
  if (!isPlainObject(value)) {
    return { valid: false, errors: ['log record must be a plain object'] };
  }
  if (!isPositiveInt(value.seq)) errors.push('seq must be a positive integer');
  if (!isIsoTimestamp(value.ts)) errors.push('ts must be a valid ISO-8601 string');
  if (!isNonEmptyString(value.runId)) errors.push('runId must be a non-empty string');
  if (!isNonEmptyString(value.callId)) errors.push('callId must be a non-empty string');
  if (!LOG_EVENTS.includes(/** @type {any} */ (value.event))) {
    errors.push(`event must be one of ${LOG_EVENTS.join('|')}`);
  }
  if (!isPlainObject(value.payload)) {
    errors.push('payload must be a plain object');
  } else if (value.event === 'driver_event') {
    const res = validateInvokeEvent(value.payload);
    for (const err of res.errors) errors.push(`payload.${err}`);
  } else if (value.event === 'call_end') {
    const envRes = validateResponseEnvelope(value.payload);
    for (const err of envRes.errors) errors.push(`payload.${err}`);
    if (
      envRes.valid &&
      value.payload.data !== null &&
      value.payload.code === RESPONSE_CODES.OK
    ) {
      const dataRes = validateInvokeResultData(value.payload.data);
      for (const err of dataRes.errors) errors.push(`payload.data.${err}`);
    }
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Check that a relative path does not escape cwd (no absolute paths, no `..` segments).
 * @param {unknown} relPath
 * @returns {boolean}
 */
export function isSafeRelativePath(relPath) {
  if (!isNonEmptyString(relPath)) return false;
  if (path.isAbsolute(relPath)) return false;
  const parts = relPath.split(/[\\/]/);
  return !parts.includes('..');
}

/**
 * Validate an explicit AgentIdentity contract.
 * @param {unknown} value
 * @param {string} [prefix]
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateAgentIdentity(value, prefix = 'agent') {
  /** @type {string[]} */
  const errors = [];
  if (!isPlainObject(value)) {
    return { valid: false, errors: [`${prefix} must be a plain object`] };
  }
  if (!isNonEmptyString(value.agentId) || !SAFE_ID_RE.test(value.agentId)) {
    errors.push(`${prefix}.agentId must be a non-empty safe identifier`);
  }
  if (!isNonEmptyString(value.agentRole) || !AGENT_ROLES.includes(/** @type {any} */ (value.agentRole))) {
    errors.push(`${prefix}.agentRole must be one of ${AGENT_ROLES.join('|')}`);
  }
  if (!isNonEmptyString(value.agentName)) {
    errors.push(`${prefix}.agentName must be a non-empty string`);
  }
  if (
    value.specialty !== undefined &&
    value.specialty !== null &&
    !isNonEmptyString(value.specialty)
  ) {
    errors.push(`${prefix}.specialty must be a non-empty string or null`);
  }
  if (
    value.assignedBy !== undefined &&
    value.assignedBy !== null &&
    !isNonEmptyString(value.assignedBy)
  ) {
    errors.push(`${prefix}.assignedBy must be a non-empty string or null`);
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Validate MetricConfig.
 * @param {unknown} value
 * @param {string} prefix
 * @returns {{ valid: boolean, errors: string[] }}
 */
function validateMetricConfig(value, prefix) {
  /** @type {string[]} */
  const errors = [];
  if (!isPlainObject(value)) {
    return { valid: false, errors: [`${prefix} must be a plain object`] };
  }
  if (!isNonEmptyString(value.name)) errors.push(`${prefix}.name must be a non-empty string`);
  if (!METRIC_KINDS.includes(/** @type {any} */ (value.kind))) {
    errors.push(`${prefix}.kind must be one of ${METRIC_KINDS.join('|')}`);
  }
  if (value.kind === 'json_field' && !isNonEmptyString(value.key)) {
    errors.push(`${prefix}.key is required when kind is "json_field"`);
  }
  if (value.kind === 'regex') {
    if (!isNonEmptyString(value.pattern)) {
      errors.push(`${prefix}.pattern is required when kind is "regex"`);
    } else {
      try {
        new RegExp(value.pattern);
      } catch {
        errors.push(`${prefix}.pattern is not a valid regex`);
      }
    }
  }
  if (!METRIC_DIRECTIONS.includes(/** @type {any} */ (value.direction))) {
    errors.push(`${prefix}.direction must be one of ${METRIC_DIRECTIONS.join('|')}`);
  }
  if (
    value.target !== undefined &&
    value.target !== null &&
    (typeof value.target !== 'number' || !Number.isFinite(value.target))
  ) {
    errors.push(`${prefix}.target must be a finite number or null`);
  }
  if (value.primary !== undefined && typeof value.primary !== 'boolean') {
    errors.push(`${prefix}.primary must be a boolean`);
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Validate a single dynamic EvalDimensionConfig.
 * @param {unknown} value
 * @param {string} [prefix]
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateEvalDimensionConfig(value, prefix = 'eval.dimension') {
  /** @type {string[]} */
  const errors = [];
  if (!isPlainObject(value)) {
    return { valid: false, errors: [`${prefix} must be a plain object`] };
  }
  if (!isNonEmptyString(value.id) || !SAFE_ID_RE.test(value.id)) {
    errors.push(`${prefix}.id must be a non-empty safe identifier`);
  }
  if (!isNonEmptyString(value.name)) {
    errors.push(`${prefix}.name must be a non-empty string`);
  }
  if (!isNonEmptyString(value.kind) || !EVAL_DIMENSION_KINDS.includes(/** @type {any} */ (value.kind))) {
    errors.push(`${prefix}.kind must be one of ${EVAL_DIMENSION_KINDS.join('|')}`);
  }
  if (
    value.description !== undefined &&
    value.description !== null &&
    !isNonEmptyString(value.description)
  ) {
    errors.push(`${prefix}.description must be a non-empty string or null`);
  }
  if (value.blocking !== undefined && typeof value.blocking !== 'boolean') {
    errors.push(`${prefix}.blocking must be a boolean`);
  }
  if (value.kind === 'hard_check' || value.kind === 'hard_metric') {
    if (!isNonEmptyString(value.command)) {
      errors.push(`${prefix}.command must be a non-empty string for ${value.kind}`);
    }
    if (value.args !== undefined) {
      if (!Array.isArray(value.args) || value.args.some((a) => typeof a !== 'string')) {
        errors.push(`${prefix}.args must be an array of strings`);
      }
    }
    if (value.cwd !== undefined && value.cwd !== null && !isSafeRelativePath(value.cwd)) {
      errors.push(`${prefix}.cwd must be a safe relative path without ".." or null`);
    }
    if (value.timeoutMs !== undefined && value.timeoutMs !== null && !isPositiveInt(value.timeoutMs)) {
      errors.push(`${prefix}.timeoutMs must be a positive integer or null`);
    }
    if (value.envErrorPatterns !== undefined) {
      if (
        !Array.isArray(value.envErrorPatterns) ||
        value.envErrorPatterns.some((p) => !isNonEmptyString(p))
      ) {
        errors.push(`${prefix}.envErrorPatterns must be an array of non-empty regex strings`);
      } else {
        for (const pat of value.envErrorPatterns) {
          try {
            new RegExp(pat);
          } catch {
            errors.push(`${prefix}.envErrorPatterns contains invalid regex: ${pat}`);
          }
        }
      }
    }
    if (value.kind === 'hard_metric') {
      const mRes = validateMetricConfig(value.metric, `${prefix}.metric`);
      errors.push(...mRes.errors);
    } else if (value.metric !== undefined && value.metric !== null) {
      const mRes = validateMetricConfig(value.metric, `${prefix}.metric`);
      errors.push(...mRes.errors);
    }
  } else if (value.kind === 'llm_judge') {
    if (!isNonEmptyString(value.rubric)) {
      errors.push(`${prefix}.rubric must be a non-empty string for llm_judge`);
    }
    if (
      value.profileName !== undefined &&
      value.profileName !== null &&
      !isNonEmptyString(value.profileName)
    ) {
      errors.push(`${prefix}.profileName must be a non-empty string or null`);
    }
    if (value.model !== undefined && value.model !== null && !isNonEmptyString(value.model)) {
      errors.push(`${prefix}.model must be a non-empty string or null`);
    }
    if (value.agent !== undefined && value.agent !== null) {
      const agRes = validateAgentIdentity(value.agent, `${prefix}.agent`);
      errors.push(...agRes.errors);
    }
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Validate LeadConfig.
 * @param {unknown} value
 * @param {string} [prefix]
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateLeadConfig(value, prefix = 'lead') {
  /** @type {string[]} */
  const errors = [];
  if (!isPlainObject(value)) {
    return { valid: false, errors: [`${prefix} must be a plain object`] };
  }
  if (
    value.planMode !== undefined &&
    (!isNonEmptyString(value.planMode) || !LEAD_PLAN_MODES.includes(/** @type {any} */ (value.planMode)))
  ) {
    errors.push(`${prefix}.planMode must be one of ${LEAD_PLAN_MODES.join('|')}`);
  }
  if (
    value.agentId !== undefined &&
    value.agentId !== null &&
    (!isNonEmptyString(value.agentId) || !SAFE_ID_RE.test(value.agentId))
  ) {
    errors.push(`${prefix}.agentId must be a safe identifier or null`);
  }
  if (
    value.agentName !== undefined &&
    value.agentName !== null &&
    !isNonEmptyString(value.agentName)
  ) {
    errors.push(`${prefix}.agentName must be a non-empty string or null`);
  }
  if (
    value.profileName !== undefined &&
    value.profileName !== null &&
    !isNonEmptyString(value.profileName)
  ) {
    errors.push(`${prefix}.profileName must be a non-empty string or null`);
  }
  if (value.model !== undefined && value.model !== null && !isNonEmptyString(value.model)) {
    errors.push(`${prefix}.model must be a non-empty string or null`);
  }
  if (value.timeoutMs !== undefined && value.timeoutMs !== null && !isPositiveInt(value.timeoutMs)) {
    errors.push(`${prefix}.timeoutMs must be a positive integer or null`);
  }
  if (value.replanOnWatchdog !== undefined && typeof value.replanOnWatchdog !== 'boolean') {
    errors.push(`${prefix}.replanOnWatchdog must be a boolean`);
  }
  if (
    value.planSummary !== undefined &&
    value.planSummary !== null &&
    !isNonEmptyString(value.planSummary)
  ) {
    errors.push(`${prefix}.planSummary must be a non-empty string or null`);
  }
  if (value.roster !== undefined) {
    if (!Array.isArray(value.roster)) {
      errors.push(`${prefix}.roster must be an array of AgentIdentity`);
    } else {
      for (let i = 0; i < value.roster.length; i += 1) {
        const res = validateAgentIdentity(value.roster[i], `${prefix}.roster[${i}]`);
        errors.push(...res.errors);
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Validate ReviewerConfig.
 * @param {unknown} value
 * @param {string} [prefix]
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateReviewerConfig(value, prefix = 'reviewer') {
  /** @type {string[]} */
  const errors = [];
  if (!isPlainObject(value)) {
    return { valid: false, errors: [`${prefix} must be a plain object`] };
  }
  if (
    value.agentId !== undefined &&
    value.agentId !== null &&
    (!isNonEmptyString(value.agentId) || !SAFE_ID_RE.test(value.agentId))
  ) {
    errors.push(`${prefix}.agentId must be a safe identifier or null`);
  }
  if (
    value.agentName !== undefined &&
    value.agentName !== null &&
    !isNonEmptyString(value.agentName)
  ) {
    errors.push(`${prefix}.agentName must be a non-empty string or null`);
  }
  if (
    value.profileName !== undefined &&
    value.profileName !== null &&
    !isNonEmptyString(value.profileName)
  ) {
    errors.push(`${prefix}.profileName must be a non-empty string or null`);
  }
  if (value.model !== undefined && value.model !== null && !isNonEmptyString(value.model)) {
    errors.push(`${prefix}.model must be a non-empty string or null`);
  }
  if (value.timeoutMs !== undefined && value.timeoutMs !== null && !isPositiveInt(value.timeoutMs)) {
    errors.push(`${prefix}.timeoutMs must be a positive integer or null`);
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Validate an AtomicFlowSpec (native sub-agent dispatch package).
 * @param {unknown} value
 * @param {string} [prefix]
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateAtomicFlowSpec(value, prefix = 'flow') {
  /** @type {string[]} */
  const errors = [];
  if (!isPlainObject(value)) {
    return { valid: false, errors: [`${prefix} must be a plain object`] };
  }
  if (!isNonEmptyString(value.id) || !SAFE_ID_RE.test(value.id)) {
    errors.push(`${prefix}.id must be a non-empty safe identifier`);
  }
  if (value.name !== undefined && value.name !== null && !isNonEmptyString(value.name)) {
    errors.push(`${prefix}.name must be a non-empty string or null`);
  }
  if (!isNonEmptyString(value.prompt)) {
    errors.push(`${prefix}.prompt must be a non-empty string`);
  }
  if (
    value.systemPrompt !== undefined &&
    value.systemPrompt !== null &&
    !isNonEmptyString(value.systemPrompt)
  ) {
    errors.push(`${prefix}.systemPrompt must be a non-empty string or null`);
  }
  if (value.rules !== undefined) {
    if (!Array.isArray(value.rules) || value.rules.some((r) => !isNonEmptyString(r))) {
      errors.push(`${prefix}.rules must be an array of non-empty strings`);
    }
  }
  if (value.contextFiles !== undefined) {
    if (!Array.isArray(value.contextFiles) || value.contextFiles.some((f) => !isNonEmptyString(f))) {
      errors.push(`${prefix}.contextFiles must be an array of non-empty strings`);
    }
  }
  if (
    value.profileName !== undefined &&
    value.profileName !== null &&
    !isNonEmptyString(value.profileName)
  ) {
    errors.push(`${prefix}.profileName must be a non-empty string or null`);
  }
  if (value.model !== undefined && value.model !== null && !isNonEmptyString(value.model)) {
    errors.push(`${prefix}.model must be a non-empty string or null`);
  }
  if (value.timeoutMs !== undefined && value.timeoutMs !== null && !isPositiveInt(value.timeoutMs)) {
    errors.push(`${prefix}.timeoutMs must be a positive integer or null`);
  }
  if (
    value.outputSchema !== undefined &&
    value.outputSchema !== null &&
    !isPlainObject(value.outputSchema)
  ) {
    errors.push(`${prefix}.outputSchema must be a plain object or null`);
  }
  if (value.agent !== undefined && value.agent !== null) {
    const agRes = validateAgentIdentity(value.agent, `${prefix}.agent`);
    errors.push(...agRes.errors);
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Validate EvalConfig (external verification harness configuration, legacy single-command or dynamic dimensions[]).
 * @param {unknown} value
 * @param {string} [prefix]
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateEvalConfig(value, prefix = 'eval') {
  /** @type {string[]} */
  const errors = [];
  if (!isPlainObject(value)) {
    return { valid: false, errors: [`${prefix} must be a plain object`] };
  }

  let hasHardDimension = false;
  if (value.dimensions !== undefined) {
    if (!Array.isArray(value.dimensions) || value.dimensions.length === 0) {
      errors.push(`${prefix}.dimensions must be a non-empty array when provided`);
    } else {
      const seenIds = new Set();
      for (let i = 0; i < value.dimensions.length; i += 1) {
        const dim = value.dimensions[i];
        const res = validateEvalDimensionConfig(dim, `${prefix}.dimensions[${i}]`);
        errors.push(...res.errors);
        if (isPlainObject(dim) && isNonEmptyString(dim.id)) {
          if (seenIds.has(dim.id)) {
            errors.push(`${prefix}.dimensions[${i}].id duplicates "${dim.id}"`);
          }
          seenIds.add(dim.id);
        }
        if (
          isPlainObject(dim) &&
          (dim.kind === 'hard_check' || dim.kind === 'hard_metric')
        ) {
          hasHardDimension = true;
        }
      }
    }
  }

  const hasTopLevelCommand = value.command !== undefined && value.command !== null;
  if (hasTopLevelCommand) {
    if (!isNonEmptyString(value.command)) {
      errors.push(`${prefix}.command must be a non-empty string`);
    }
  } else if (!hasHardDimension) {
    errors.push(
      `${prefix}.command must be a non-empty string (or provide at least one hard_check/hard_metric in ${prefix}.dimensions)`
    );
  }

  if (value.args !== undefined) {
    if (!Array.isArray(value.args) || value.args.some((a) => typeof a !== 'string')) {
      errors.push(`${prefix}.args must be an array of strings`);
    }
  }
  if (value.cwd !== undefined && value.cwd !== null && !isNonEmptyString(value.cwd)) {
    errors.push(`${prefix}.cwd must be a non-empty string or null`);
  }
  if (value.timeoutMs !== undefined && !isPositiveInt(value.timeoutMs)) {
    errors.push(`${prefix}.timeoutMs must be a positive integer`);
  }
  if (value.protectedPaths !== undefined) {
    if (
      !Array.isArray(value.protectedPaths) ||
      value.protectedPaths.some((p) => !isSafeRelativePath(p))
    ) {
      errors.push(`${prefix}.protectedPaths must be an array of safe relative paths without ".."`);
    }
  }
  if (value.envErrorPatterns !== undefined) {
    if (
      !Array.isArray(value.envErrorPatterns) ||
      value.envErrorPatterns.some((p) => !isNonEmptyString(p))
    ) {
      errors.push(`${prefix}.envErrorPatterns must be an array of non-empty regex strings`);
    } else {
      for (const pat of value.envErrorPatterns) {
        try {
          new RegExp(pat);
        } catch {
          errors.push(`${prefix}.envErrorPatterns contains invalid regex: ${pat}`);
        }
      }
    }
  }
  if (value.metric !== undefined && value.metric !== null) {
    const mRes = validateMetricConfig(value.metric, `${prefix}.metric`);
    errors.push(...mRes.errors);
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Validate FlowRunRequest (autonomous flow run specification).
 * @param {unknown} value
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateFlowRunRequest(value) {
  /** @type {string[]} */
  const errors = [];
  if (!isPlainObject(value)) {
    return { valid: false, errors: ['flow request must be a plain object'] };
  }
  if (value.runId !== undefined && value.runId !== null && (!isNonEmptyString(value.runId) || !SAFE_ID_RE.test(value.runId))) {
    errors.push('runId must be a safe identifier or null');
  }
  if (
    value.resumeRunId !== undefined &&
    value.resumeRunId !== null &&
    (!isNonEmptyString(value.resumeRunId) || !SAFE_ID_RE.test(value.resumeRunId))
  ) {
    errors.push('resumeRunId must be a safe identifier or null');
  }
  if (
    isNonEmptyString(value.runId) &&
    isNonEmptyString(value.resumeRunId) &&
    value.runId !== value.resumeRunId
  ) {
    errors.push('runId and resumeRunId cannot specify different IDs');
  }
  if (value.resetToBest !== undefined && typeof value.resetToBest !== 'boolean') {
    errors.push('resetToBest must be a boolean');
  }
  if (value.resetToBest === true && !isNonEmptyString(value.resumeRunId)) {
    errors.push('resetToBest requires resumeRunId');
  }
  if (
    value.resumeGuidance !== undefined &&
    value.resumeGuidance !== null &&
    !isNonEmptyString(value.resumeGuidance)
  ) {
    errors.push('resumeGuidance must be a non-empty string or null');
  }
  if (value.goal !== undefined && value.goal !== null && !isNonEmptyString(value.goal)) {
    errors.push('goal must be a non-empty string or null');
  }
  if (value.title !== undefined && value.title !== null && !isNonEmptyString(value.title)) {
    errors.push('title must be a non-empty string or null');
  }
  if (value.lead !== undefined && value.lead !== null) {
    const leadRes = validateLeadConfig(value.lead, 'lead');
    errors.push(...leadRes.errors);
  }
  if (value.reviewer !== undefined && value.reviewer !== null) {
    const revRes = validateReviewerConfig(value.reviewer, 'reviewer');
    errors.push(...revRes.errors);
  }
  if (!isNonEmptyString(value.cwd) || !path.isAbsolute(value.cwd)) {
    errors.push('cwd must be an absolute directory path');
  }
  if (value.profileName !== undefined && value.profileName !== null && !isNonEmptyString(value.profileName)) {
    errors.push('profileName must be a non-empty string or null');
  }
  if (value.model !== undefined && value.model !== null && !isNonEmptyString(value.model)) {
    errors.push('model must be a non-empty string or null');
  }
  if (value.enableSnapshot !== undefined && typeof value.enableSnapshot !== 'boolean') {
    errors.push('enableSnapshot must be a boolean');
  }

  const hasGoal = isNonEmptyString(value.goal);
  const hasSingle = value.flow !== undefined;
  const hasList = value.flows !== undefined;

  if (hasSingle && hasList) {
    errors.push('provide at most one of flow or flows');
  } else if (hasSingle) {
    const res = validateAtomicFlowSpec(value.flow, 'flow');
    errors.push(...res.errors);
  } else if (hasList) {
    if (!Array.isArray(value.flows) || value.flows.length === 0) {
      errors.push('flows must be a non-empty array of AtomicFlowSpec');
    } else {
      for (let i = 0; i < value.flows.length; i += 1) {
        const res = validateAtomicFlowSpec(value.flows[i], `flows[${i}]`);
        errors.push(...res.errors);
      }
    }
  } else if (!hasGoal) {
    errors.push('provide exactly one of flow or flows (or specify goal for Lead Agent planning)');
  }

  if (value.eval !== undefined && value.eval !== null) {
    const evalRes = validateEvalConfig(value.eval, 'eval');
    errors.push(...evalRes.errors);
  } else if (!hasGoal) {
    errors.push('eval must be a plain object (or specify goal for Lead Agent planning)');
  }

  if (value.strategy !== undefined) {
    const s = value.strategy;
    if (!isPlainObject(s)) {
      errors.push('strategy must be a plain object');
    } else {
      if (s.mode !== undefined && !STRATEGY_MODES.includes(/** @type {any} */ (s.mode))) {
        errors.push(`strategy.mode must be one of ${STRATEGY_MODES.join('|')}`);
      }
      if (s.windowSize !== undefined && (!isPositiveInt(s.windowSize) || s.windowSize < 2)) {
        errors.push('strategy.windowSize must be an integer >= 2');
      }
      if (s.maxSteps !== undefined && !isPositiveInt(s.maxSteps)) {
        errors.push('strategy.maxSteps must be a positive integer');
      }
      if (s.timeboxMs !== undefined && !isPositiveInt(s.timeboxMs)) {
        errors.push('strategy.timeboxMs must be a positive integer');
      }
      if (s.maxConsecutiveSameError !== undefined && !isPositiveInt(s.maxConsecutiveSameError)) {
        errors.push('strategy.maxConsecutiveSameError must be a positive integer');
      }
      if (s.maxNoChangeSteps !== undefined && !isPositiveInt(s.maxNoChangeSteps)) {
        errors.push('strategy.maxNoChangeSteps must be a positive integer');
      }
      if (s.maxRecoveryAttempts !== undefined && !isNonNegativeInt(s.maxRecoveryAttempts)) {
        errors.push('strategy.maxRecoveryAttempts must be a non-negative integer');
      }
      if (s.fallbackProfiles !== undefined) {
        if (
          !Array.isArray(s.fallbackProfiles) ||
          s.fallbackProfiles.some((p) => !isNonEmptyString(p))
        ) {
          errors.push('strategy.fallbackProfiles must be an array of non-empty strings');
        }
      }
      if (s.stopOnPass !== undefined && typeof s.stopOnPass !== 'boolean') {
        errors.push('strategy.stopOnPass must be a boolean');
      }
      if (s.reuseSession !== undefined && typeof s.reuseSession !== 'boolean') {
        errors.push('strategy.reuseSession must be a boolean');
      }
    }
  }

  if (value.prompts !== undefined) {
    const promptRes = validatePromptsConfig(value.prompts, 'prompts');
    errors.push(...promptRes.errors);
  }

  return { valid: errors.length === 0, errors };
}
