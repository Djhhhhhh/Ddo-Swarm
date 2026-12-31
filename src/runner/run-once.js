import crypto from 'node:crypto';
import path from 'node:path';
import { RESPONSE_CODES, createEnvelope } from '../contracts/schemas.js';
import { validateInvokeRequest } from '../contracts/validate.js';
import { createEventLog } from '../log/event-log.js';
import { resolvePromptCatalog } from '../prompts/catalog.js';
import { createDriverRegistry } from '../provider/registry.js';

/**
 * Generate a compact timestamped ID with random hex suffix.
 * @param {string} prefix
 * @returns {string}
 */
export function generateId(prefix) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  return `${prefix}-${stamp}-${crypto.randomBytes(2).toString('hex')}`;
}

/**
 * Build a JSON-serializable snapshot of InvokeRequest without AbortSignal.
 * @param {import('../contracts/schemas.js').InvokeRequest} request
 */
function serializeRequestSnapshot(request) {
  return {
    runId: request.runId,
    callId: request.callId,
    parentCallId: request.parentCallId,
    attempt: request.attempt,
    profileName: request.profileName,
    model: request.model,
    sessionId: request.sessionId,
    cwd: request.cwd,
    timeoutMs: request.timeoutMs,
    input: request.input,
    metadata: request.metadata,
  };
}

/**
 * Orchestrate a single invocation:
 * resolve runId/callId/profileName/model -> append call_start -> invoke Layer 1 -> append driver_event -> append call_end.
 *
 * @param {{
 *   config: import('../contracts/schemas.js').SwarmConfig,
 *   input: import('../contracts/schemas.js').TaskInput,
 *   profileName?: string | null,
 *   model?: string | null,
 *   runId?: string | null,
 *   callId?: string | null,
 *   parentCallId?: string | null,
 *   attempt?: number | null,
 *   sessionId?: string | null,
 *   cwd?: string | null,
 *   timeoutMs?: number | null,
 *   metadata?: Record<string, string | number | boolean | null> | null,
 *   signal?: AbortSignal | null,
 *   configPath?: string | null,
 *   promptTemplates?: Record<string, string> | null,
 *   registry?: ReturnType<typeof createDriverRegistry>,
 *   eventLog?: ReturnType<typeof createEventLog>,
 * }} opts
 * @returns {Promise<import('../contracts/schemas.js').ResponseEnvelope>}
 */
export async function runOnce(opts) {
  const { config } = opts;
  const registry = opts.registry ?? createDriverRegistry();
  const runId = opts.runId ?? generateId('run');
  const callId = opts.callId ?? generateId('call');
  const profileName = opts.profileName ?? config.activeProfile;
  const profile = config.profiles?.[profileName];
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const timeoutMs = opts.timeoutMs ?? profile?.timeoutMs ?? config.defaultTimeoutMs;

  /** @type {import('../contracts/schemas.js').InvokeRequest} */
  const request = {
    runId,
    callId,
    parentCallId: opts.parentCallId ?? null,
    attempt: opts.attempt ?? 1,
    profileName,
    model: opts.model ?? null,
    sessionId: opts.sessionId ?? null,
    cwd,
    timeoutMs,
    input: {
      prompt: opts.input?.prompt,
      systemPrompt: opts.input?.systemPrompt ?? null,
      contextFiles: opts.input?.contextFiles ?? [],
      outputSchema: opts.input?.outputSchema ?? null,
    },
    metadata: opts.metadata ? { ...opts.metadata } : {},
    signal: opts.signal ?? null,
  };

  const reqCheck = validateInvokeRequest(request);
  if (!reqCheck.valid) {
    return createEnvelope(RESPONSE_CODES.INVALID_REQUEST, 'invalid invoke request', {
      runId,
      callId,
      errors: reqCheck.errors,
    });
  }

  if (!profile) {
    return createEnvelope(
      RESPONSE_CODES.PROFILE_OR_DRIVER_NOT_FOUND,
      `profile not found: ${profileName}`,
      {
        runId,
        callId,
        profileName,
        availableProfiles: Object.keys(config.profiles ?? {}),
      }
    );
  }
  if (profile.enabled === false) {
    return createEnvelope(
      RESPONSE_CODES.PROFILE_OR_DRIVER_NOT_FOUND,
      `profile is disabled: ${profileName}`,
      {
        runId,
        callId,
        profileName,
      }
    );
  }

  let promptTemplates = opts.promptTemplates ?? null;
  if (!promptTemplates) {
    const resolvedPrompts = resolvePromptCatalog(config?.prompts, {
      configBaseDir: opts.configPath ? path.dirname(opts.configPath) : cwd,
    });
    if (resolvedPrompts.code !== RESPONSE_CODES.OK || !resolvedPrompts.data) {
      return resolvedPrompts;
    }
    promptTemplates = /** @type {any} */ (resolvedPrompts.data).templates;
  }

  const eventLog = opts.eventLog ?? createEventLog(config.logDir, runId);
  eventLog.append('call_start', callId, serializeRequestSnapshot(request));

  const envelope = await registry.invoke(
    config,
    request,
    (event) => {
      eventLog.append('driver_event', callId, /** @type {any} */ (event));
    },
    { promptTemplates }
  );

  eventLog.append('call_end', callId, /** @type {any} */ (envelope));

  return createEnvelope(
    envelope.code,
    envelope.message,
    envelope.data ? { ...envelope.data, logPath: eventLog.logPath } : { logPath: eventLog.logPath }
  );
}
