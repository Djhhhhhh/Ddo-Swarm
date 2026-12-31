import path from 'node:path';
import {
  AGY_EFFORTS,
  AGY_MODES,
  AGY_OPTION_KEYS,
  BUILTIN_DRIVER_KINDS,
  INVOKE_EVENT_TYPES,
  LOG_EVENTS,
  RESPONSE_CODES,
  SCHEMA_VERSION,
  USAGE_KEYS,
  VALID_RESPONSE_CODE_SET,
} from './schemas.js';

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
      if (!/^[a-zA-Z0-9._-]+$/.test(name)) {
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
