import { RESPONSE_CODES, createEnvelope } from '../contracts/schemas.js';
import {
  isPlainObject,
  validateInvokeRequest,
  validateResponseEnvelope,
} from '../contracts/validate.js';
import { agyCliDriver } from './drivers/agy-cli.js';
import { stubDriver } from './drivers/stub.js';

/**
 * Layer 1 unified driver registry.
 * Upper layers only talk to this abstraction (`invoke()`), never to concrete CLI drivers.
 * @param {{ registerDefaults?: boolean }} [opts]
 */
export function createDriverRegistry(opts = {}) {
  const { registerDefaults = true } = opts;
  /** @type {Map<string, any>} */
  const drivers = new Map();

  /**
   * Register a Layer 2 DriverPlugin.
   * Returns a standard 5-digit ResponseEnvelope.
   * @param {any} plugin
   * @returns {import('../contracts/schemas.js').ResponseEnvelope}
   */
  function register(plugin) {
    if (
      !isPlainObject(plugin) ||
      typeof plugin.kind !== 'string' ||
      plugin.kind.trim().length === 0 ||
      typeof plugin.buildCommand !== 'function' ||
      typeof plugin.execute !== 'function'
    ) {
      return createEnvelope(
        RESPONSE_CODES.INVALID_DRIVER_PLUGIN,
        'driver plugin must expose non-empty kind, buildCommand(), and execute()',
        { kind: isPlainObject(plugin) ? (plugin.kind ?? null) : null }
      );
    }
    drivers.set(plugin.kind, plugin);
    return createEnvelope(RESPONSE_CODES.OK, 'ok', { kind: plugin.kind });
  }

  /**
   * Lookup a registered driver by kind.
   * @param {string} kind
   */
  function get(kind) {
    return drivers.get(kind) ?? null;
  }

  /**
   * Return all registered driver kinds.
   * @returns {string[]}
   */
  function listKinds() {
    return [...drivers.keys()];
  }

  /**
   * Invoke a profile via Layer 1 unified contract.
   * Validates request, enforces profile.enabled, binds runId/callId/eventSeq on events,
   * and validates the returned 5-digit ResponseEnvelope.
   *
   * @param {import('../contracts/schemas.js').SwarmConfig} config
   * @param {import('../contracts/schemas.js').InvokeRequest} request
   * @param {((event: import('../contracts/schemas.js').InvokeEvent) => void) | null} [onEvent]
   * @param {{ promptTemplates?: Record<string, string> | null } | null} [invokeOpts]
   * @returns {Promise<import('../contracts/schemas.js').ResponseEnvelope>}
   */
  async function invoke(config, request, onEvent = null, invokeOpts = null) {
    const reqCheck = validateInvokeRequest(request);
    if (!reqCheck.valid) {
      return createEnvelope(RESPONSE_CODES.INVALID_REQUEST, 'invalid invoke request', {
        runId: isPlainObject(request) ? (request.runId ?? null) : null,
        callId: isPlainObject(request) ? (request.callId ?? null) : null,
        errors: reqCheck.errors,
      });
    }

    const profile = config?.profiles?.[request.profileName];
    if (!profile) {
      return createEnvelope(
        RESPONSE_CODES.PROFILE_OR_DRIVER_NOT_FOUND,
        `profile not found: ${request.profileName}`,
        {
          runId: request.runId,
          callId: request.callId,
          profileName: request.profileName,
          availableProfiles: config?.profiles ? Object.keys(config.profiles) : [],
        }
      );
    }
    if (profile.enabled === false) {
      return createEnvelope(
        RESPONSE_CODES.PROFILE_OR_DRIVER_NOT_FOUND,
        `profile is disabled: ${request.profileName}`,
        {
          runId: request.runId,
          callId: request.callId,
          profileName: request.profileName,
        }
      );
    }

    const driver = drivers.get(profile.kind);
    if (!driver) {
      return createEnvelope(
        RESPONSE_CODES.PROFILE_OR_DRIVER_NOT_FOUND,
        `driver kind not registered: ${profile.kind}`,
        {
          runId: request.runId,
          callId: request.callId,
          profileName: request.profileName,
          driverKind: profile.kind,
          availableKinds: listKinds(),
        }
      );
    }

    const normalizedRequest = {
      ...request,
      parentCallId: request.parentCallId ?? null,
      attempt: request.attempt ?? 1,
      model: request.model ?? null,
      sessionId: request.sessionId ?? null,
      input: {
        prompt: request.input.prompt,
        systemPrompt: request.input.systemPrompt ?? null,
        contextFiles: request.input.contextFiles ?? [],
        outputSchema: request.input.outputSchema ?? null,
      },
      metadata: request.metadata ? { ...request.metadata } : {},
      signal: request.signal ?? null,
    };

    let eventSeq = 0;
    /**
     * @param {{ type: 'text' | 'tool_use' | 'tool_result' | 'stderr' | 'system', timestamp?: string, text?: string | null, raw?: Record<string, unknown> | string | null }} rawEv
     */
    const emitEvent = (rawEv) => {
      eventSeq += 1;
      /** @type {import('../contracts/schemas.js').InvokeEvent} */
      const ev = {
        runId: normalizedRequest.runId,
        callId: normalizedRequest.callId,
        eventSeq,
        type: rawEv.type,
        timestamp: rawEv.timestamp ?? new Date().toISOString(),
        text: rawEv.text !== undefined ? rawEv.text : null,
        raw: rawEv.raw !== undefined ? rawEv.raw : null,
      };
      if (onEvent) onEvent(ev);
    };

    const startMs = Date.now();
    try {
      const driverCtx = { promptTemplates: invokeOpts?.promptTemplates ?? null };
      const envelope = await driver.execute(normalizedRequest, profile, emitEvent, driverCtx);
      const envCheck = validateResponseEnvelope(envelope);
      if (!envCheck.valid) {
        return createEnvelope(
          RESPONSE_CODES.INTERNAL_ERROR,
          'driver returned invalid response envelope',
          {
            runId: normalizedRequest.runId,
            callId: normalizedRequest.callId,
            profileName: normalizedRequest.profileName,
            driverKind: profile.kind,
            errors: envCheck.errors,
          }
        );
      }
      return envelope;
    } catch (err) {
      return createEnvelope(
        RESPONSE_CODES.CLI_EXEC_FAILED,
        err instanceof Error ? err.message : String(err),
        {
          runId: normalizedRequest.runId,
          callId: normalizedRequest.callId,
          parentCallId: normalizedRequest.parentCallId,
          attempt: normalizedRequest.attempt,
          profileName: normalizedRequest.profileName,
          driverKind: profile.kind,
          model: normalizedRequest.model ?? profile.model ?? null,
          sessionId: normalizedRequest.sessionId,
          exitCode: null,
          durationMs: Date.now() - startMs,
          outputText: null,
          structuredOutput: null,
          usage: null,
          stderrSummary: null,
          metadata: normalizedRequest.metadata,
        }
      );
    }
  }

  if (registerDefaults) {
    register(agyCliDriver);
    register(stubDriver);
  }

  return { register, get, listKinds, invoke };
}
