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
  GIT_REPO_REQUIRED: 40901,
  EVAL_TAMPERED: 40902,
  FLOW_STOPPED_BY_WATCHDOG: 42201,
  LEAD_PLAN_INVALID: 42202,
  CLI_ABORTED: 49901,
  INTERNAL_ERROR: 50000,
  SNAPSHOT_ERROR: 50001,
  LEDGER_ERROR: 50002,
  CLI_EXEC_FAILED: 50201,
  CLI_TIMEOUT: 50401,
});

export const VALID_RESPONSE_CODE_SET = new Set(Object.values(RESPONSE_CODES));

export const BUILTIN_DRIVER_KINDS = Object.freeze(['agy-cli', 'stub']);
export const DEFAULT_PROMPT_LOCALE = 'zh-CN';
export const SUPPORTED_PROMPT_LOCALES = Object.freeze(['zh-CN']);
export const PROMPT_CONFIG_KEYS = new Set(['locale', 'templateFile', 'templates']);
export const PROMPT_TEMPLATE_KEYS = Object.freeze([
  'dispatch.header',
  'dispatch.agentIdentitySection',
  'dispatch.rulesSection',
  'dispatch.metricSection',
  'dispatch.metricNone',
  'dispatch.metricDirectionHigher',
  'dispatch.metricDirectionLower',
  'dispatch.feedbackSection',
  'dispatch.priorVerdictFallback',
  'dispatch.noChangeHint',
  'dispatch.driverWarningHint',
  'dispatch.recoverySection',
  'dispatch.resumeSection',
  'lead.planSystem',
  'lead.planPrompt',
  'lead.replanSystem',
  'lead.replanPrompt',
  'reviewer.system',
  'reviewer.prompt',
  'driver.systemInstructions',
  'driver.contextFiles',
  'eval.tamperedBefore',
  'eval.tamperedDuring',
  'eval.tamperedOnDriverFailure',
  'eval.driverError',
  'eval.processOutcome',
  'eval.terminatedBySignal',
  'eval.exitedNonZero',
  'eval.passed',
  'eval.metricExtractFailed',
  'eval.metricBaseline',
  'eval.metricDelta',
  'eval.metricPassed',
  'eval.metricRegressed',
  'eval.reviewRejected',
]);
export const PROMPT_TEMPLATE_KEY_SET = new Set(PROMPT_TEMPLATE_KEYS);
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

export const LOG_EVENTS = Object.freeze([
  'call_start',
  'driver_event',
  'call_end',
  'lead_plan',
  'lead_replan',
  'flow_start',
  'flow_resume',
  'watchdog_recovery',
  'span_snapshot',
  'span_eval',
  'span_review',
  'span_decision',
  'flow_end',
]);

export const AGENT_ROLES = Object.freeze(['lead', 'worker', 'reviewer', 'verifier']);
export const EVAL_DIMENSION_KINDS = Object.freeze(['hard_check', 'hard_metric', 'llm_judge']);
export const EVAL_DIMENSION_STATUSES = Object.freeze([
  'pass',
  'fail',
  'warn',
  'skipped',
  'tampered',
]);
export const LEAD_PLAN_MODES = Object.freeze(['auto', 'declared', 'disabled']);

export const STRATEGY_MODES = Object.freeze(['ratchet', 'window']);
export const METRIC_KINDS = Object.freeze(['json_field', 'regex']);
export const METRIC_DIRECTIONS = Object.freeze(['higher_is_better', 'lower_is_better']);
export const VERDICT_CLASSES = Object.freeze([
  'PASS',
  'PASS_IMPROVED',
  'METRIC_REGRESSED',
  'ASSERT_FAILED',
  'REVIEW_REJECTED',
  'ENV_OR_COMPILE_BROKEN',
  'REWARD_HACKING_SUSPECTED',
]);
export const BRANCH_OUTCOMES = Object.freeze([
  'keep',
  'window_hold',
  'reset',
  'quarantined',
  'stopped',
]);
export const RUN_STATUSES = Object.freeze([
  'running',
  'completed',
  'stopped',
  'tampered',
  'failed',
]);

export const DEFAULT_EVAL_TIMEOUT_MS = 60000;
export const DEFAULT_FLOW_MAX_STEPS = 5;
export const DEFAULT_FLOW_TIMEBOX_MS = 600000;
export const DEFAULT_WINDOW_SIZE = 2;
export const DEFAULT_MAX_CONSECUTIVE_SAME_ERROR = 3;
export const DEFAULT_MAX_NO_CHANGE_STEPS = 2;
export const DEFAULT_MAX_RECOVERY_ATTEMPTS = 1;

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
 * @typedef {Object} PromptsConfig
 * @property {'zh-CN'} [locale]
 * @property {string | null} [templateFile]
 * @property {Record<string, string>} [templates]
 */

/**
 * @typedef {Object} SwarmConfig
 * @property {string} schemaVersion
 * @property {string} activeProfile
 * @property {string} logDir
 * @property {number} defaultTimeoutMs
 * @property {Record<string, ProfileConfig>} profiles
 * @property {PromptsConfig} [prompts]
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
 * @property {'call_start' | 'driver_event' | 'call_end' | 'flow_start' | 'flow_resume' | 'watchdog_recovery' | 'span_snapshot' | 'span_eval' | 'span_decision' | 'flow_end'} event
 * @property {Record<string, unknown>} payload
 */

/**
 * @typedef {Object} AgentIdentity
 * @property {string} agentId
 * @property {'lead' | 'worker' | 'reviewer' | 'verifier'} agentRole
 * @property {string} agentName
 * @property {string | null} [specialty]
 * @property {string | null} [assignedBy]
 */

/**
 * @typedef {Object} LeadConfig
 * @property {'auto' | 'declared' | 'disabled'} [planMode]
 * @property {string | null} [agentId]
 * @property {string | null} [agentName]
 * @property {string | null} [profileName]
 * @property {string | null} [model]
 * @property {number | null} [timeoutMs]
 * @property {boolean} [replanOnWatchdog]
 * @property {string | null} [planSummary]
 * @property {AgentIdentity[]} [roster]
 */

/**
 * @typedef {Object} ReviewerConfig
 * @property {string | null} [agentId]
 * @property {string | null} [agentName]
 * @property {string | null} [profileName]
 * @property {string | null} [model]
 * @property {number | null} [timeoutMs]
 */

/**
 * @typedef {Object} AtomicFlowSpec
 * @property {string} id
 * @property {string | null} [name]
 * @property {string} prompt
 * @property {string | null} [systemPrompt]
 * @property {string[]} [rules]
 * @property {string[]} [contextFiles]
 * @property {string | null} [profileName]
 * @property {string | null} [model]
 * @property {number | null} [timeoutMs]
 * @property {Record<string, unknown> | null} [outputSchema]
 * @property {AgentIdentity | null} [agent]
 */

/**
 * @typedef {Object} MetricConfig
 * @property {string} name
 * @property {'json_field' | 'regex'} kind
 * @property {string} [key]
 * @property {string} [pattern]
 * @property {'higher_is_better' | 'lower_is_better'} direction
 * @property {number | null} [target]
 * @property {boolean} [primary]
 */

/**
 * @typedef {Object} EvalDimensionConfig
 * @property {string} id
 * @property {string} name
 * @property {'hard_check' | 'hard_metric' | 'llm_judge'} kind
 * @property {string | null} [description]
 * @property {boolean} [blocking]
 * @property {string | null} [command]
 * @property {string[]} [args]
 * @property {string | null} [cwd]
 * @property {number | null} [timeoutMs]
 * @property {string[]} [envErrorPatterns]
 * @property {MetricConfig | null} [metric]
 * @property {string | null} [rubric]
 * @property {string | null} [profileName]
 * @property {string | null} [model]
 * @property {AgentIdentity | null} [agent]
 */

/**
 * @typedef {Object} EvalDimensionResult
 * @property {string} id
 * @property {string} name
 * @property {'hard_check' | 'hard_metric' | 'llm_judge'} kind
 * @property {boolean} blocking
 * @property {'pass' | 'fail' | 'warn' | 'skipped' | 'tampered'} status
 * @property {number | null} [exitCode]
 * @property {number | null} [durationMs]
 * @property {string | null} [metricName]
 * @property {number | null} [metricValue]
 * @property {number | null} [metricDelta]
 * @property {string | null} [summary]
 * @property {string | null} [evidence]
 * @property {string | null} [rationale]
 * @property {string | null} [reviewerAgentId]
 */

/**
 * @typedef {Object} EvalConfig
 * @property {string} [command]
 * @property {string[]} [args]
 * @property {string | null} [cwd]
 * @property {number} [timeoutMs]
 * @property {string[]} [protectedPaths]
 * @property {MetricConfig | null} [metric]
 * @property {string[]} [envErrorPatterns]
 * @property {EvalDimensionConfig[]} [dimensions]
 */

/**
 * @typedef {Object} EvalVerdict
 * @property {'PASS' | 'PASS_IMPROVED' | 'METRIC_REGRESSED' | 'ASSERT_FAILED' | 'REVIEW_REJECTED' | 'ENV_OR_COMPILE_BROKEN' | 'REWARD_HACKING_SUSPECTED'} verdictClass
 * @property {boolean} evalDigestOk
 * @property {string[]} tamperedPaths
 * @property {number | null} exitCode
 * @property {number} durationMs
 * @property {boolean} timedOut
 * @property {number | null} metricValue
 * @property {string | null} errorFingerprint
 * @property {string} summary
 * @property {EvalDimensionResult[] | null} [dimensionResults]
 */

/**
 * @typedef {Object} FlowStrategy
 * @property {'ratchet' | 'window'} mode
 * @property {number} windowSize
 * @property {number} maxSteps
 * @property {number} timeboxMs
 * @property {number} maxConsecutiveSameError
 * @property {number} maxNoChangeSteps
 * @property {number} maxRecoveryAttempts
 * @property {string[]} fallbackProfiles
 * @property {boolean} stopOnPass
 * @property {boolean} reuseSession
 */

/**
 * @typedef {Object} OperatorSpan
 * @property {string} spanId
 * @property {string} runId
 * @property {string | null} parentSpanId
 * @property {number} stepIndex
 * @property {string} flowId
 * @property {string} callId
 * @property {string} profileName
 * @property {string | null} model
 * @property {string | null} [agentId]
 * @property {'lead' | 'worker' | 'reviewer' | 'verifier' | null} [agentRole]
 * @property {string | null} [agentName]
 * @property {string | null} [assignedBy]
 * @property {string | null} preTreeSha
 * @property {string | null} postTreeSha
 * @property {'keep' | 'window_hold' | 'reset' | 'quarantined' | 'stopped'} branchOutcome
 * @property {'PASS' | 'PASS_IMPROVED' | 'METRIC_REGRESSED' | 'ASSERT_FAILED' | 'REVIEW_REJECTED' | 'ENV_OR_COMPILE_BROKEN' | 'REWARD_HACKING_SUSPECTED'} verdictClass
 * @property {number | null} metricValue
 * @property {string | null} errorFingerprint
 * @property {number} durationMs
 * @property {number | null} totalTokens
 * @property {string | null} summary
 * @property {EvalDimensionResult[] | null} [evalResults]
 * @property {string} createdAt
 */

/**
 * @typedef {Object} FlowRunRequest
 * @property {string | null} [runId]
 * @property {string | null} [resumeRunId]
 * @property {boolean} [resetToBest]
 * @property {string | null} [resumeGuidance]
 * @property {string | null} [goal]
 * @property {string | null} [title]
 * @property {LeadConfig | null} [lead]
 * @property {ReviewerConfig | null} [reviewer]
 * @property {string} cwd
 * @property {string | null} [profileName]
 * @property {string | null} [model]
 * @property {AtomicFlowSpec} [flow]
 * @property {AtomicFlowSpec[]} [flows]
 * @property {EvalConfig} [eval]
 * @property {Partial<FlowStrategy>} [strategy]
 * @property {boolean} [enableSnapshot]
 * @property {PromptsConfig} [prompts]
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
