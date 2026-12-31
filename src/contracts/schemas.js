export const SCHEMA_VERSION = '1';
export const DEFAULT_TIMEOUT_MS = 300000;

/**
 * Standard 5-digit HTTP-style business response codes.
 * The first 3 digits align with HTTP status semantics.
 */
export const RESPONSE_CODES = Object.freeze({
  OK: 20000,
  CLI_USAGE_ERROR: 40001,
  INVALID_CONFIG: 40002,
  INVALID_REQUEST: 40003,
  INVALID_DRIVER_PLUGIN: 40004,
  FILE_NOT_FOUND: 40401,
  PROFILE_OR_DRIVER_NOT_FOUND: 40402,
  CLI_BINARY_MISSING: 40403,
  CLI_ABORTED: 49901,
  INTERNAL_ERROR: 50000,
  CLI_EXEC_FAILED: 50201,
  CLI_TIMEOUT: 50401,
});

export const VALID_RESPONSE_CODE_SET = new Set(Object.values(RESPONSE_CODES));

export const BUILTIN_DRIVER_KINDS = Object.freeze(['agy-cli', 'stub']);
export const AGY_EFFORTS = Object.freeze(['none', 'low', 'medium', 'high', 'xhigh', 'max']);
export const AGY_MODES = Object.freeze(['accept-edits', 'auto', 'plan']);
export const AGY_OPTION_KEYS = new Set([
  'effort',
  'mode',
  'sandbox',
  'disableSlashCommands',
  'noServer',
  'extraArgs',
]);

export const INVOKE_EVENT_TYPES = Object.freeze([
  'text',
  'tool_use',
  'tool_result',
  'stderr',
  'system',
]);

export const LOG_EVENTS = Object.freeze(['call_start', 'driver_event', 'call_end']);

export const USAGE_KEYS = Object.freeze([
  'inputTokens',
  'outputTokens',
  'thinkingTokens',
  'cacheReadTokens',
  'totalTokens',
]);

/**
 * @typedef {Object} ResponseEnvelope
 * @property {number} code
 * @property {string} message
 * @property {Record<string, unknown> | null} data
 */

/**
 * @typedef {Object} AgyCliOptions
 * @property {'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null} [effort]
 * @property {'accept-edits' | 'auto' | 'plan' | null} [mode]
 * @property {boolean} [sandbox]
 * @property {boolean} [disableSlashCommands]
 * @property {boolean} [noServer]
 * @property {string[]} [extraArgs]
 */

/**
 * @typedef {Object} ProfileConfig
 * @property {string} kind
 * @property {string | null} command
 * @property {string | null} model
 * @property {number | null} timeoutMs
 * @property {boolean} enabled
 * @property {Record<string, unknown>} options
 */

/**
 * @typedef {Object} SwarmConfig
 * @property {string} schemaVersion
 * @property {string} activeProfile
 * @property {string} logDir
 * @property {number} defaultTimeoutMs
 * @property {Record<string, ProfileConfig>} profiles
 */

/**
 * @typedef {Object} TaskInput
 * @property {string} prompt
 * @property {string | null} systemPrompt
 * @property {string[]} contextFiles
 * @property {Record<string, unknown> | null} outputSchema
 */

/**
 * @typedef {Object} InvokeRequest
 * @property {string} runId
 * @property {string} callId
 * @property {string | null} parentCallId
 * @property {number} attempt
 * @property {string} profileName
 * @property {string | null} model
 * @property {string | null} sessionId
 * @property {string} cwd
 * @property {number} timeoutMs
 * @property {TaskInput} input
 * @property {Record<string, string | number | boolean | null>} metadata
 * @property {AbortSignal | null} signal
 */

/**
 * @typedef {Object} InvokeEvent
 * @property {string} runId
 * @property {string} callId
 * @property {number} eventSeq
 * @property {'text' | 'tool_use' | 'tool_result' | 'stderr' | 'system'} type
 * @property {string} timestamp
 * @property {string | null} text
 * @property {Record<string, unknown> | string | null} raw
 */

/**
 * @typedef {Object} UsageMetrics
 * @property {number | null} inputTokens
 * @property {number | null} outputTokens
 * @property {number | null} thinkingTokens
 * @property {number | null} cacheReadTokens
 * @property {number | null} totalTokens
 */

/**
 * @typedef {Object} InvokeResultData
 * @property {string} runId
 * @property {string} callId
 * @property {string | null} parentCallId
 * @property {number} attempt
 * @property {string} profileName
 * @property {string} driverKind
 * @property {string | null} model
 * @property {string | null} sessionId
 * @property {number | null} exitCode
 * @property {number} durationMs
 * @property {string | null} outputText
 * @property {unknown} structuredOutput
 * @property {UsageMetrics | null} usage
 * @property {string | null} stderrSummary
 * @property {Record<string, string | number | boolean | null>} metadata
 */

/**
 * @typedef {Object} LogRecord
 * @property {number} seq
 * @property {string} ts
 * @property {string} runId
 * @property {string} callId
 * @property {'call_start' | 'driver_event' | 'call_end'} event
 * @property {Record<string, unknown>} payload
 */

/**
 * Create a normalized 5-digit ResponseEnvelope.
 * @param {number} code
 * @param {string} message
 * @param {Record<string, unknown> | null} [data]
 * @returns {ResponseEnvelope}
 */
export function createEnvelope(code, message, data = null) {
  return { code, message, data };
}

/**
 * Map a 5-digit business response code to a CLI process exit code.
 * @param {number} code
 * @returns {0 | 1 | 2}
 */
export function exitCodeForResponse(code) {
  if (code === RESPONSE_CODES.OK) return 0;
  if (code === RESPONSE_CODES.CLI_USAGE_ERROR) return 2;
  return 1;
}
