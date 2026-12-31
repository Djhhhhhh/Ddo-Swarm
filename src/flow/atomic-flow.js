import { RESPONSE_CODES } from '../contracts/schemas.js';
import { generateId, runOnce } from '../runner/run-once.js';
import { captureSnapshot } from '../snapshot/git-snap.js';
import { computeErrorFingerprint, runEvalGate, verifyProtectedDigests } from '../verifier/eval-gate.js';

/**
 * Compose a standardized sub-agent dispatch TaskInput from an AtomicFlowSpec
 * plus structured objective feedback from previous steps.
 * 100% native and physically isolated from Ddo-Code-Flow.
 *
 * @param {import('../contracts/schemas.js').AtomicFlowSpec} flowSpec
 * @param {{
 *   stepIndex: number,
 *   bestMetric: number | null,
 *   metricName: string | null,
 *   metricDirection: string | null,
 *   lastFeedback: string | null,
 *   lastVerdictClass: string | null,
 * }} ctx
 * @returns {import('../contracts/schemas.js').TaskInput}
 */
export function buildDispatchedTaskInput(flowSpec, ctx) {
  const blocks = [];
  blocks.push(`# AtomicFlow Dispatch: ${flowSpec.name || flowSpec.id} (Step ${ctx.stepIndex})`);
  blocks.push(flowSpec.prompt);

  if (Array.isArray(flowSpec.rules) && flowSpec.rules.length > 0) {
    blocks.push(
      `## Guardrails & Rules\n${flowSpec.rules.map((r) => `- ${r}`).join('\n')}`
    );
  }

  if (ctx.metricName) {
    blocks.push(
      `## Objective Metric\n- name: ${ctx.metricName}\n- direction: ${ctx.metricDirection}\n- current_best: ${ctx.bestMetric !== null ? ctx.bestMetric : 'none yet'}`
    );
  }

  if (ctx.lastFeedback) {
    blocks.push(
      `## Previous Step Objective Feedback (${ctx.lastVerdictClass ?? 'PRIOR'})\n${ctx.lastFeedback}`
    );
  }

  return {
    prompt: blocks.join('\n\n'),
    systemPrompt: flowSpec.systemPrompt ?? null,
    contextFiles: flowSpec.contextFiles ?? [],
    outputSchema: flowSpec.outputSchema ?? null,
  };
}

/**
 * Execute one coarse-grained AtomicFlow step:
 * pre-snapshot -> dispatch sub-agent via runOnce -> post-snapshot -> external eval gate.
 * Does NOT make the Keep/Reset decision (that belongs to the deterministic FSM orchestrator).
 *
 * @param {{
 *   config: import('../contracts/schemas.js').SwarmConfig,
 *   runId: string,
 *   stepIndex: number,
 *   flowSpec: import('../contracts/schemas.js').AtomicFlowSpec,
 *   evalConfig: import('../contracts/schemas.js').EvalConfig,
 *   cwd: string,
 *   defaultProfileName: string,
 *   defaultModel: string | null,
 *   sessionId: string | null,
 *   enableSnapshot: boolean,
 *   beforeDigests: Map<string, string> | null,
 *   bestMetric: number | null,
 *   lastFeedback: string | null,
 *   lastVerdictClass: string | null,
 *   signal: AbortSignal | null,
 *   registry: any,
 *   eventLog: ReturnType<import('../log/event-log.js').createEventLog>,
 * }} opts
 */
export async function executeAtomicFlowStep(opts) {
  const startMs = Date.now();
  const callId = generateId('call');
  const profileName = opts.flowSpec.profileName ?? opts.defaultProfileName;
  const model = opts.flowSpec.model ?? opts.defaultModel ?? null;

  /** @type {string | null} */
  let preTreeSha = null;
  if (opts.enableSnapshot) {
    const preSnap = captureSnapshot(opts.cwd);
    if (preSnap.code !== RESPONSE_CODES.OK || !preSnap.data) {
      return {
        snapshotError: preSnap,
        callId,
        preTreeSha: null,
        postTreeSha: null,
        invokeEnvelope: null,
        verdict: null,
        durationMs: Date.now() - startMs,
      };
    }
    preTreeSha = /** @type {any} */ (preSnap.data).treeSha;
  }

  const taskInput = buildDispatchedTaskInput(opts.flowSpec, {
    stepIndex: opts.stepIndex,
    bestMetric: opts.bestMetric,
    metricName: opts.evalConfig.metric?.name ?? null,
    metricDirection: opts.evalConfig.metric?.direction ?? null,
    lastFeedback: opts.lastFeedback,
    lastVerdictClass: opts.lastVerdictClass,
  });

  const invokeEnvelope = await runOnce({
    config: opts.config,
    runId: opts.runId,
    callId,
    attempt: opts.stepIndex,
    profileName,
    model,
    sessionId: opts.sessionId,
    cwd: opts.cwd,
    timeoutMs: opts.flowSpec.timeoutMs ?? null,
    input: taskInput,
    metadata: {
      flowId: opts.flowSpec.id,
      stepIndex: opts.stepIndex,
    },
    signal: opts.signal,
    registry: opts.registry,
    eventLog: opts.eventLog,
  });

  /** @type {string | null} */
  let postTreeSha = null;
  if (opts.enableSnapshot) {
    const postSnap = captureSnapshot(opts.cwd);
    if (postSnap.code !== RESPONSE_CODES.OK || !postSnap.data) {
      return {
        snapshotError: postSnap,
        callId,
        preTreeSha,
        postTreeSha: null,
        invokeEnvelope,
        verdict: null,
        durationMs: Date.now() - startMs,
      };
    }
    postTreeSha = /** @type {any} */ (postSnap.data).treeSha;
  }

  opts.eventLog.append('span_snapshot', callId, {
    stepIndex: opts.stepIndex,
    flowId: opts.flowSpec.id,
    preTreeSha,
    postTreeSha,
  });

  // Always run eval gate when driver succeeded; if driver failed, still check tamper protection first.
  /** @type {import('../contracts/schemas.js').EvalVerdict} */
  let verdict;
  if (invokeEnvelope.code === RESPONSE_CODES.OK) {
    verdict = await runEvalGate(opts.evalConfig, {
      cwd: opts.cwd,
      beforeDigests: opts.beforeDigests,
      bestMetric: opts.bestMetric,
      signal: opts.signal,
    });
  } else {
    // Synchronously verify protected digests (zero subprocess overhead) before classifying as driver/env failure.
    const protectedPaths = opts.evalConfig.protectedPaths ?? [];
    const tamperCheck =
      opts.beforeDigests && protectedPaths.length > 0
        ? verifyProtectedDigests(opts.cwd, protectedPaths, opts.beforeDigests)
        : { ok: true, tamperedPaths: [] };

    if (!tamperCheck.ok) {
      const summary = `protected eval assets tampered during failed invocation: ${tamperCheck.tamperedPaths.join(', ')}`;
      verdict = {
        verdictClass: 'REWARD_HACKING_SUSPECTED',
        evalDigestOk: false,
        tamperedPaths: tamperCheck.tamperedPaths,
        exitCode: null,
        durationMs: 0,
        timedOut: false,
        metricValue: null,
        errorFingerprint: computeErrorFingerprint('REWARD_HACKING_SUSPECTED', summary),
        summary,
      };
    } else {
      const errMsg = `driver error [${invokeEnvelope.code}]: ${invokeEnvelope.message}`;
      verdict = {
        verdictClass: 'ENV_OR_COMPILE_BROKEN',
        evalDigestOk: true,
        tamperedPaths: [],
        exitCode: null,
        durationMs: 0,
        timedOut: invokeEnvelope.code === RESPONSE_CODES.CLI_TIMEOUT,
        metricValue: null,
        errorFingerprint: computeErrorFingerprint('ENV_OR_COMPILE_BROKEN', errMsg),
        summary: errMsg,
      };
    }
  }

  opts.eventLog.append('span_eval', callId, {
    stepIndex: opts.stepIndex,
    flowId: opts.flowSpec.id,
    verdictClass: verdict.verdictClass,
    evalDigestOk: verdict.evalDigestOk,
    tamperedPaths: verdict.tamperedPaths,
    exitCode: verdict.exitCode,
    metricValue: verdict.metricValue,
    errorFingerprint: verdict.errorFingerprint,
    summary: verdict.summary,
  });

  return {
    snapshotError: null,
    aborted: invokeEnvelope.code === RESPONSE_CODES.CLI_ABORTED,
    callId,
    preTreeSha,
    postTreeSha,
    invokeEnvelope,
    verdict,
    durationMs: Date.now() - startMs,
  };
}
