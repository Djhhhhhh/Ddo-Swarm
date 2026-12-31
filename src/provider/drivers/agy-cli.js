import path from 'node:path';
import { RESPONSE_CODES, createEnvelope } from '../../contracts/schemas.js';
import { isPlainObject } from '../../contracts/validate.js';
import { getDefaultPromptTemplates, renderPromptTemplate } from '../../prompts/catalog.js';
import { runProcess } from '../process-runner.js';

/**
 * Normalize raw agy usage object to 5-field UsageMetrics (missing values are null).
 * @param {unknown} rawUsage
 * @returns {import('../../contracts/schemas.js').UsageMetrics | null}
 */
export function normalizeAgyUsage(rawUsage) {
  if (!isPlainObject(rawUsage)) return null;
  /** @param {unknown} v */
  const intOrNull = (v) =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null;

  return {
    inputTokens: intOrNull(rawUsage.input_tokens),
    outputTokens: intOrNull(rawUsage.output_tokens),
    thinkingTokens: intOrNull(rawUsage.thinking_tokens),
    cacheReadTokens: intOrNull(rawUsage.cache_read_tokens),
    totalTokens: intOrNull(rawUsage.total_tokens),
  };
}

/**
 * Compose prompt text by prepending optional systemPrompt and contextFiles list
 * using configurable prompt templates (defaulting to builtin zh-CN)
 * without mutating any user CLI settings.
 * @param {import('../../contracts/schemas.js').TaskInput} input
 * @param {Record<string, string> | null} [promptTemplates]
 * @returns {string}
 */
export function composeAgyPrompt(input, promptTemplates = null) {
  const tpl = promptTemplates ?? getDefaultPromptTemplates();
  const sections = [];
  if (input.systemPrompt) {
    sections.push(
      renderPromptTemplate(tpl['driver.systemInstructions'], {
        systemPrompt: input.systemPrompt,
      })
    );
  }
  if (input.contextFiles && input.contextFiles.length > 0) {
    sections.push(
      renderPromptTemplate(tpl['driver.contextFiles'], {
        contextFiles: input.contextFiles.map((f) => `- ${f}`).join('\n'),
      })
    );
  }
  sections.push(input.prompt);
  return sections.join('\n\n');
}

/**
 * Parse a single NDJSON stdout line from `agy -p --output-format stream-json`.
 * Never throws on non-JSON lines.
 * @param {string} line
 * @returns {{
 *   type: 'text' | 'tool_use' | 'tool_result' | 'stderr' | 'system',
 *   text: string | null,
 *   raw: Record<string, unknown> | string | null,
 *   sessionId: string | null,
 *   textDelta: string | null,
 *   resultResponse: string | null,
 *   usage: import('../../contracts/schemas.js').UsageMetrics | null,
 *   structuredOutput: unknown,
 *   hasStructuredOutput: boolean,
 *   terminalStatus: string | null,
 *   errorMessage: string | null,
 *   deniedActions: string[],
 * }}
 */
export function parseAgyStreamLine(line) {
  /** @type {unknown} */
  let parsed = null;
  try {
    parsed = JSON.parse(line);
  } catch {
    return {
      type: 'text',
      text: line,
      raw: line,
      sessionId: null,
      textDelta: line,
      resultResponse: null,
      usage: null,
      structuredOutput: null,
      hasStructuredOutput: false,
      terminalStatus: null,
      errorMessage: null,
      deniedActions: [],
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      type: 'system',
      text: line,
      raw: line,
      sessionId: null,
      textDelta: null,
      resultResponse: null,
      usage: null,
      structuredOutput: null,
      hasStructuredOutput: false,
      terminalStatus: null,
      errorMessage: null,
      deniedActions: [],
    };
  }

  const eventName = typeof parsed.event === 'string' ? parsed.event : null;
  if (eventName === 'init') {
    const convId =
      typeof parsed.conversation_id === 'string'
        ? parsed.conversation_id
        : isPlainObject(parsed.init) && typeof parsed.init.conversation_id === 'string'
          ? parsed.init.conversation_id
          : null;
    return {
      type: 'system',
      text: convId ? `session initialized: ${convId}` : 'session initialized',
      raw: parsed,
      sessionId: convId,
      textDelta: null,
      resultResponse: null,
      usage: null,
      structuredOutput: null,
      hasStructuredOutput: false,
      terminalStatus: null,
      errorMessage: null,
      deniedActions: [],
    };
  }

  if (eventName === 'step_update' && isPlainObject(parsed.step_update)) {
    const step = parsed.step_update;
    const convId = typeof step.conversation_id === 'string' ? step.conversation_id : null;
    const delta = typeof step.text_delta === 'string' ? step.text_delta : null;
    const usage = normalizeAgyUsage(step.usage);
    const stepType = typeof step.step_type === 'string' ? step.step_type : null;
    const state = typeof step.state === 'string' ? step.state : null;

    if (delta !== null) {
      return {
        type: 'text',
        text: delta,
        raw: parsed,
        sessionId: convId,
        textDelta: delta,
        resultResponse: null,
        usage,
        structuredOutput: null,
        hasStructuredOutput: false,
        terminalStatus: null,
        errorMessage: null,
        deniedActions: [],
      };
    }

    if (stepType === 'tool') {
      return {
        type: state === 'DONE' ? 'tool_result' : 'tool_use',
        text: state ? `tool step ${state}` : 'tool step',
        raw: parsed,
        sessionId: convId,
        textDelta: null,
        resultResponse: null,
        usage,
        structuredOutput: null,
        hasStructuredOutput: false,
        terminalStatus: null,
        errorMessage: null,
        deniedActions: [],
      };
    }

    return {
      type: 'system',
      text: stepType ? `${stepType}${state ? ` (${state})` : ''}` : null,
      raw: parsed,
      sessionId: convId,
      textDelta: null,
      resultResponse: null,
      usage,
      structuredOutput: null,
      hasStructuredOutput: false,
      terminalStatus: null,
      errorMessage: null,
      deniedActions: [],
    };
  }

  if (eventName === 'result' && isPlainObject(parsed.result)) {
    const res = parsed.result;
    const convId = typeof res.conversation_id === 'string' ? res.conversation_id : null;
    const status = typeof res.status === 'string' ? res.status : null;
    const usage = normalizeAgyUsage(res.usage);
    const hasStructured = 'structured_output' in res && res.structured_output !== undefined;
    const structuredOutput = hasStructured ? res.structured_output : null;
    const errMsg = typeof res.error === 'string' ? res.error : null;
    const resultResponse = typeof res.response === 'string' ? res.response : null;
    const deniedActions = Array.isArray(res.denied_actions)
      ? res.denied_actions
          .map((item) => {
            if (typeof item === 'string') return item.trim();
            if (isPlainObject(item)) {
              const display = typeof item.display_name === 'string' ? item.display_name.trim() : '';
              const action = typeof item.action === 'string' ? item.action.trim() : '';
              if (action && display && display !== action) return `${action}(${display})`;
              return action || display;
            }
            return '';
          })
          .filter(Boolean)
      : [];
    return {
      type: 'system',
      text: status ? `result status: ${status}` : 'result received',
      raw: parsed,
      sessionId: convId,
      textDelta: null,
      resultResponse,
      usage,
      structuredOutput,
      hasStructuredOutput: hasStructured,
      terminalStatus: status,
      errorMessage: errMsg,
      deniedActions,
    };
  }

  return {
    type: 'system',
    text: eventName,
    raw: parsed,
    sessionId: typeof parsed.conversation_id === 'string' ? parsed.conversation_id : null,
    textDelta: null,
    resultResponse: null,
    usage: normalizeAgyUsage(parsed.usage),
    structuredOutput: null,
    hasStructuredOutput: false,
    terminalStatus: null,
    errorMessage: null,
    deniedActions: [],
  };
}

/**
 * Official Antigravity CLI (agy 1.6.7) non-interactive driver.
 * Zero proxies, zero writes to ~/.gemini/antigravity-cli/settings.json.
 */
export const agyCliDriver = {
  kind: 'agy-cli',

  /**
   * Build exact argv for `agy` aligned with `agy --help`.
   * @param {import('../../contracts/schemas.js').InvokeRequest} request
   * @param {import('../../contracts/schemas.js').ProfileConfig} profileConfig
   * @param {Record<string, string> | null} [promptTemplates]
   */
  buildCommand(request, profileConfig, promptTemplates = null) {
    const command = profileConfig.command ?? 'agy';
    const options = /** @type {import('../../contracts/schemas.js').AgyCliOptions} */ (
      profileConfig.options ?? {}
    );
    const effectiveModel = request.model ?? profileConfig.model ?? null;
    const promptText = composeAgyPrompt(request.input, promptTemplates);

    const args = ['-p', promptText, '--output-format', 'stream-json'];

    if (effectiveModel) args.push('--model', effectiveModel);
    if (options.effort) args.push('--effort', options.effort);
    if (options.mode) args.push('--mode', options.mode);
    if (request.sessionId) args.push('--resume', request.sessionId);
    if (request.input.outputSchema) {
      args.push('--json-schema', JSON.stringify(request.input.outputSchema));
    }

    if (request.input.contextFiles && request.input.contextFiles.length > 0) {
      const dirs = new Set();
      for (const filePath of request.input.contextFiles) {
        const resolved = path.resolve(request.cwd, filePath);
        dirs.add(path.dirname(resolved));
      }
      for (const dir of dirs) {
        args.push('--add-dir', dir);
      }
    }

    if (options.sandbox) args.push('--sandbox');
    if (options.disableSlashCommands) args.push('--disable-slash-commands');
    if (options.noServer) args.push('--no-server');
    if (request.timeoutMs) args.push('--print-timeout', `${request.timeoutMs}ms`);
    if (Array.isArray(options.extraArgs) && options.extraArgs.length > 0) {
      args.push(...options.extraArgs);
    }

    return { command, args };
  },

  /**
   * Execute `agy` as a direct child process and normalize events & response envelope.
   * @param {import('../../contracts/schemas.js').InvokeRequest} request
   * @param {import('../../contracts/schemas.js').ProfileConfig} profileConfig
   * @param {(ev: { type: 'text' | 'tool_use' | 'tool_result' | 'stderr' | 'system', timestamp: string, text: string | null, raw: Record<string, unknown> | string | null }) => void} onEvent
   * @param {{ promptTemplates?: Record<string, string> | null } | null} [driverCtx]
   * @returns {Promise<import('../../contracts/schemas.js').ResponseEnvelope>}
   */
  async execute(request, profileConfig, onEvent, driverCtx = null) {
    const { command, args } = this.buildCommand(
      request,
      profileConfig,
      driverCtx?.promptTemplates ?? null
    );
    const effectiveModel = request.model ?? profileConfig.model ?? null;

    let sessionId = request.sessionId ?? null;
    let outputText = '';
    let hasOutput = false;
    /** @type {string | null} */
    let resultResponse = null;
    /** @type {unknown} */
    let structuredOutput = null;
    /** @type {import('../../contracts/schemas.js').UsageMetrics | null} */
    let usage = null;
    /** @type {string | null} */
    let terminalStatus = null;
    /** @type {string | null} */
    let terminalError = null;
    /** @type {string[]} */
    const deniedActions = [];

    const procResult = await runProcess({
      command,
      args,
      cwd: request.cwd,
      timeoutMs: request.timeoutMs,
      signal: request.signal,
      stdinText: null,
      onStdoutLine: (line) => {
        const parsed = parseAgyStreamLine(line);
        if (parsed.sessionId) sessionId = parsed.sessionId;
        if (parsed.textDelta !== null) {
          hasOutput = true;
          outputText += parsed.textDelta;
        }
        if (parsed.resultResponse !== null) {
          resultResponse = parsed.resultResponse;
        }
        if (parsed.usage) usage = parsed.usage;
        if (parsed.hasStructuredOutput) structuredOutput = parsed.structuredOutput;
        if (parsed.terminalStatus) terminalStatus = parsed.terminalStatus;
        if (parsed.errorMessage) terminalError = parsed.errorMessage;
        if (parsed.deniedActions.length > 0) {
          for (const da of parsed.deniedActions) {
            if (!deniedActions.includes(da)) deniedActions.push(da);
          }
        }
        onEvent({
          type: parsed.type,
          timestamp: new Date().toISOString(),
          text: parsed.text,
          raw: parsed.raw,
        });
      },
      onStderrLine: (line) => {
        onEvent({
          type: 'stderr',
          timestamp: new Date().toISOString(),
          text: line,
          raw: line,
        });
      },
    });

    const finalOutputText =
      outputText.length > 0 ? outputText : (resultResponse ?? (hasOutput ? outputText : null));

    let effectiveStderrSummary = procResult.stderrSummary;
    if (deniedActions.length > 0) {
      const deniedTag = `denied_actions: ${deniedActions.join(', ')}`;
      if (!effectiveStderrSummary) {
        effectiveStderrSummary = deniedTag;
      } else if (!effectiveStderrSummary.includes(deniedTag)) {
        effectiveStderrSummary = `${deniedTag}\n${effectiveStderrSummary}`;
      }
    }

    /** @type {import('../../contracts/schemas.js').InvokeResultData} */
    const data = {
      runId: request.runId,
      callId: request.callId,
      parentCallId: request.parentCallId ?? null,
      attempt: request.attempt ?? 1,
      profileName: request.profileName,
      driverKind: this.kind,
      model: effectiveModel,
      sessionId,
      exitCode: procResult.exitCode,
      durationMs: procResult.durationMs,
      outputText: finalOutputText,
      structuredOutput,
      usage,
      stderrSummary: effectiveStderrSummary,
      metadata: request.metadata ?? {},
    };

    if (procResult.outcome === 'binary_missing') {
      return createEnvelope(
        RESPONSE_CODES.CLI_BINARY_MISSING,
        procResult.errorMessage ?? `command not found: ${command}`,
        data
      );
    }
    if (procResult.outcome === 'aborted') {
      return createEnvelope(
        RESPONSE_CODES.CLI_ABORTED,
        procResult.errorMessage ?? 'invocation aborted',
        data
      );
    }
    if (procResult.outcome === 'timeout') {
      return createEnvelope(
        RESPONSE_CODES.CLI_TIMEOUT,
        procResult.errorMessage ?? `timed out after ${request.timeoutMs}ms`,
        data
      );
    }
    if (procResult.outcome === 'spawn_error' || procResult.exitCode !== 0 || terminalStatus === 'ERROR') {
      return createEnvelope(
        RESPONSE_CODES.CLI_EXEC_FAILED,
        terminalError ?? procResult.errorMessage ?? 'agy execution failed',
        data
      );
    }

    return createEnvelope(RESPONSE_CODES.OK, 'ok', data);
  },
};
