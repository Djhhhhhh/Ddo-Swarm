import fs from 'node:fs';
import path from 'node:path';
import { RESPONSE_CODES, createEnvelope } from '../../contracts/schemas.js';

/**
 * Safely resolve a relative path inside cwd without escaping.
 * @param {string} cwd
 * @param {string} relPath
 * @returns {string}
 */
function resolveInsideCwd(cwd, relPath) {
  const base = path.resolve(cwd);
  const full = path.resolve(base, relPath);
  if (!full.startsWith(base + path.sep)) {
    throw new Error(`stub file action escapes or targets cwd root: ${relPath}`);
  }
  return full;
}

/**
 * Apply optional scripted file mutations for deterministic offline flow E2E tests.
 * @param {string} cwd
 * @param {Record<string, any>} stepOpts
 */
function applyStubFileActions(cwd, stepOpts) {
  if (stepOpts.writeFiles && typeof stepOpts.writeFiles === 'object') {
    for (const [relPath, content] of Object.entries(stepOpts.writeFiles)) {
      const target = resolveInsideCwd(cwd, relPath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, String(content), 'utf8');
    }
  }
  if (Array.isArray(stepOpts.deleteFiles)) {
    for (const relPath of stepOpts.deleteFiles) {
      const target = resolveInsideCwd(cwd, String(relPath));
      if (fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
      }
    }
  }
}

/**
 * Sleep honoring AbortSignal.
 * @param {number} ms
 * @param {AbortSignal | null} signal
 * @returns {Promise<'done' | 'aborted'>}
 */
function waitMs(ms, signal) {
  if (ms <= 0) return Promise.resolve(signal?.aborted ? 'aborted' : 'done');
  if (signal?.aborted) return Promise.resolve('aborted');
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve('done');
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve('aborted');
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Deterministic in-memory stub driver for offline unit & E2E tests.
 * Never spawns a subprocess or performs network calls.
 */
export const stubDriver = {
  kind: 'stub',

  /**
   * Stub driver does not invoke an external binary.
   */
  buildCommand() {
    return null;
  },

  /**
   * Execute deterministic event replay and response envelope generation.
   * Supported `profileConfig.options` fields:
   * - delayMs?: number
   * - events?: Array<{ type?: string, text?: string | null, raw?: unknown }>
   * - outputText?: string | null
   * - structuredOutput?: unknown
   * - usage?: UsageMetrics | null
   * - sessionId?: string | null
   * - simulateCode?: number (e.g. 20000, 40403, 49901, 50201, 50401)
   * - exitCode?: number | null
   * - stderrSummary?: string | null
   * - errorMessage?: string | null
   *
   * @param {import('../../contracts/schemas.js').InvokeRequest} request
   * @param {import('../../contracts/schemas.js').ProfileConfig} profileConfig
   * @param {(ev: { type: 'text' | 'tool_use' | 'tool_result' | 'stderr' | 'system', timestamp: string, text: string | null, raw: Record<string, unknown> | string | null }) => void} onEvent
   * @returns {Promise<import('../../contracts/schemas.js').ResponseEnvelope>}
   */
  async execute(request, profileConfig, onEvent) {
    const startMs = Date.now();
    const baseOpts = /** @type {Record<string, any>} */ (profileConfig.options ?? {});
    const stepIndex = Math.max(0, (request.attempt ?? 1) - 1);
    const stepOverride =
      Array.isArray(baseOpts.steps) && baseOpts.steps.length > 0
        ? baseOpts.steps[Math.min(stepIndex, baseOpts.steps.length - 1)]
        : null;
    const opts =
      stepOverride && typeof stepOverride === 'object'
        ? { ...baseOpts, ...stepOverride }
        : baseOpts;
    const effectiveModel = request.model ?? profileConfig.model ?? null;
    const delayMs = typeof opts.delayMs === 'number' && opts.delayMs > 0 ? opts.delayMs : 0;
    const simulateCode =
      typeof opts.simulateCode === 'number' ? opts.simulateCode : RESPONSE_CODES.OK;

    if (request.signal?.aborted) {
      return createEnvelope(RESPONSE_CODES.CLI_ABORTED, 'stub invocation aborted', {
        runId: request.runId,
        callId: request.callId,
        parentCallId: request.parentCallId ?? null,
        attempt: request.attempt ?? 1,
        profileName: request.profileName,
        driverKind: this.kind,
        model: effectiveModel,
        sessionId: request.sessionId ?? null,
        exitCode: null,
        durationMs: Date.now() - startMs,
        outputText: null,
        structuredOutput: null,
        usage: null,
        stderrSummary: null,
        metadata: request.metadata ?? {},
      });
    }

    const willTimeout = delayMs > request.timeoutMs;
    const waitDuration = willTimeout ? request.timeoutMs : delayMs;
    const waited = await waitMs(waitDuration, request.signal ?? null);

    if (waited === 'aborted') {
      return createEnvelope(RESPONSE_CODES.CLI_ABORTED, 'stub invocation aborted', {
        runId: request.runId,
        callId: request.callId,
        parentCallId: request.parentCallId ?? null,
        attempt: request.attempt ?? 1,
        profileName: request.profileName,
        driverKind: this.kind,
        model: effectiveModel,
        sessionId: request.sessionId ?? null,
        exitCode: null,
        durationMs: Date.now() - startMs,
        outputText: null,
        structuredOutput: null,
        usage: null,
        stderrSummary: null,
        metadata: request.metadata ?? {},
      });
    }

    if (willTimeout) {
      return createEnvelope(
        RESPONSE_CODES.CLI_TIMEOUT,
        `stub timed out after ${request.timeoutMs}ms`,
        {
          runId: request.runId,
          callId: request.callId,
          parentCallId: request.parentCallId ?? null,
          attempt: request.attempt ?? 1,
          profileName: request.profileName,
          driverKind: this.kind,
          model: effectiveModel,
          sessionId: request.sessionId ?? null,
          exitCode: null,
          durationMs: Date.now() - startMs,
          outputText: null,
          structuredOutput: null,
          usage: null,
          stderrSummary: null,
          metadata: request.metadata ?? {},
        }
      );
    }

    applyStubFileActions(request.cwd, opts);

    const defaultText = `stub: ${request.input.prompt}`;
    const events = Array.isArray(opts.events)
      ? opts.events
      : [{ type: 'text', text: defaultText, raw: null }];

    for (const ev of events) {
      onEvent({
        type: ev.type ?? 'text',
        timestamp: new Date().toISOString(),
        text: ev.text !== undefined ? ev.text : null,
        raw: ev.raw !== undefined ? ev.raw : null,
      });
    }

    const isOk = simulateCode === RESPONSE_CODES.OK;
    const outputText =
      opts.outputText !== undefined ? opts.outputText : (isOk ? defaultText : null);
    const exitCode =
      opts.exitCode !== undefined
        ? opts.exitCode
        : (isOk
            ? 0
            : simulateCode === RESPONSE_CODES.CLI_EXEC_FAILED
              ? 1
              : null);

    /** @type {import('../../contracts/schemas.js').InvokeResultData} */
    const data = {
      runId: request.runId,
      callId: request.callId,
      parentCallId: request.parentCallId ?? null,
      attempt: request.attempt ?? 1,
      profileName: request.profileName,
      driverKind: this.kind,
      model: effectiveModel,
      sessionId:
        opts.sessionId !== undefined
          ? opts.sessionId
          : (request.sessionId ?? `stub-sess-${request.callId}`),
      exitCode,
      durationMs: Date.now() - startMs,
      outputText,
      structuredOutput: opts.structuredOutput !== undefined ? opts.structuredOutput : null,
      usage: opts.usage !== undefined ? opts.usage : null,
      stderrSummary: opts.stderrSummary !== undefined ? opts.stderrSummary : null,
      metadata: request.metadata ?? {},
    };

    const message = isOk
      ? 'ok'
      : (typeof opts.errorMessage === 'string' && opts.errorMessage.length > 0
          ? opts.errorMessage
          : `stub simulated code ${simulateCode}`);

    return createEnvelope(simulateCode, message, data);
  },
};
