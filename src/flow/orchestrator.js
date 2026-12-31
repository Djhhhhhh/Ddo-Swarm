import path from 'node:path';
import {
  DEFAULT_FLOW_MAX_STEPS,
  DEFAULT_FLOW_TIMEBOX_MS,
  DEFAULT_MAX_CONSECUTIVE_SAME_ERROR,
  DEFAULT_MAX_NO_CHANGE_STEPS,
  DEFAULT_WINDOW_SIZE,
  RESPONSE_CODES,
  createEnvelope,
} from '../contracts/schemas.js';
import { validateFlowRunRequest } from '../contracts/validate.js';
import { analyzePathology } from '../diag/pathology.js';
import { openLedger } from '../ledger/db.js';
import { createEventLog } from '../log/event-log.js';
import { resolvePromptCatalog } from '../prompts/catalog.js';
import { createDriverRegistry } from '../provider/registry.js';
import { writeRunReportHtml } from '../report/export-html.js';
import { generateId } from '../runner/run-once.js';
import { captureSnapshot, ensureGitRepo, restoreSnapshot } from '../snapshot/git-snap.js';
import { computeProtectedDigests } from '../verifier/eval-gate.js';
import { executeAtomicFlowStep } from './atomic-flow.js';

/**
 * Check whether an objective metric target has been reached.
 * @param {number | null} value
 * @param {import('../contracts/schemas.js').MetricConfig | null | undefined} metricCfg
 * @returns {boolean}
 */
function isMetricTargetReached(value, metricCfg) {
  if (value === null || !metricCfg || metricCfg.target === null || metricCfg.target === undefined) {
    return false;
  }
  return metricCfg.direction === 'higher_is_better'
    ? value >= metricCfg.target
    : value <= metricCfg.target;
}

/**
 * Format globally unique span ID anchored to the full runId.
 * @param {string} runId
 * @param {number} stepIndex
 * @returns {string}
 */
function makeSpanId(runId, stepIndex) {
  return `${runId}-sp-${String(stepIndex).padStart(3, '0')}`;
}

/**
 * Code-First Tree-Aware Deterministic State Machine (width=1).
 * Orchestrates single or multi-stage AtomicFlows with lossless Git snapshot/restore,
 * external anti-cheating verification, ratchet/window strategies, pathology watchdog,
 * node:sqlite WAL ledger, and optional offline HTML report export.
 *
 * @param {{
 *   config: import('../contracts/schemas.js').SwarmConfig,
 *   configPath?: string | null,
 *   request: import('../contracts/schemas.js').FlowRunRequest,
 *   ledgerPath?: string | null,
 *   exportReport?: boolean,
 *   reportPath?: string | null,
 *   signal?: AbortSignal | null,
 *   registry?: ReturnType<typeof createDriverRegistry>,
 * }} opts
 * @returns {Promise<import('../contracts/schemas.js').ResponseEnvelope>}
 */
export async function runFlow(opts) {
  const { config, request } = opts;
  const rawCwd = request?.cwd;
  const normalizedReq = {
    ...request,
    cwd:
      rawCwd === undefined
        ? process.cwd()
        : typeof rawCwd === 'string' && rawCwd.trim().length > 0
          ? path.resolve(rawCwd)
          : rawCwd,
  };

  const reqCheck = validateFlowRunRequest(normalizedReq);
  if (!reqCheck.valid) {
    return createEnvelope(RESPONSE_CODES.INVALID_REQUEST, 'invalid flow run request', {
      errors: reqCheck.errors,
    });
  }

  const defaultProfileName = normalizedReq.profileName ?? config.activeProfile;
  const defaultModel = normalizedReq.model ?? null;
  const flows = normalizedReq.flows ? normalizedReq.flows : [/** @type {any} */ (normalizedReq.flow)];

  // Validate all referenced profiles upfront before touching git/ledger.
  for (const fl of flows) {
    const pName = fl.profileName ?? defaultProfileName;
    const p = config.profiles?.[pName];
    if (!p) {
      return createEnvelope(
        RESPONSE_CODES.PROFILE_OR_DRIVER_NOT_FOUND,
        `profile not found: ${pName}`,
        { profileName: pName, availableProfiles: Object.keys(config.profiles ?? {}) }
      );
    }
    if (p.enabled === false) {
      return createEnvelope(
        RESPONSE_CODES.PROFILE_OR_DRIVER_NOT_FOUND,
        `profile is disabled: ${pName}`,
        { profileName: pName }
      );
    }
  }

  // Resolve and validate global + run-level prompt templates upfront before touching Git/ledger.
  const resolvedPrompts = resolvePromptCatalog(config?.prompts, {
    configBaseDir: opts.configPath ? path.dirname(opts.configPath) : normalizedReq.cwd,
    overridePrompts: normalizedReq.prompts ?? null,
    overrideBaseDir: normalizedReq.cwd,
  });
  if (resolvedPrompts.code !== RESPONSE_CODES.OK || !resolvedPrompts.data) {
    return resolvedPrompts;
  }
  const promptLocale = /** @type {any} */ (resolvedPrompts.data).locale;
  const promptTemplates = /** @type {any} */ (resolvedPrompts.data).templates;

  const enableSnapshot = normalizedReq.enableSnapshot !== false;
  const evalCfg = normalizedReq.eval;
  const metricCfg = evalCfg.metric ?? null;
  const strategy = {
    mode: normalizedReq.strategy?.mode ?? 'ratchet',
    windowSize: normalizedReq.strategy?.windowSize ?? DEFAULT_WINDOW_SIZE,
    maxSteps: normalizedReq.strategy?.maxSteps ?? DEFAULT_FLOW_MAX_STEPS,
    timeboxMs: normalizedReq.strategy?.timeboxMs ?? DEFAULT_FLOW_TIMEBOX_MS,
    maxConsecutiveSameError:
      normalizedReq.strategy?.maxConsecutiveSameError ?? DEFAULT_MAX_CONSECUTIVE_SAME_ERROR,
    maxNoChangeSteps: normalizedReq.strategy?.maxNoChangeSteps ?? DEFAULT_MAX_NO_CHANGE_STEPS,
    stopOnPass:
      normalizedReq.strategy?.stopOnPass !== undefined
        ? normalizedReq.strategy.stopOnPass
        : !metricCfg,
    reuseSession: normalizedReq.strategy?.reuseSession ?? false,
  };

  // Pre-flight Git check & initial snapshot.
  /** @type {string | null} */
  let initialTreeSha = null;
  if (enableSnapshot) {
    const gitCheck = ensureGitRepo(normalizedReq.cwd);
    if (gitCheck.code !== RESPONSE_CODES.OK) return gitCheck;
    const initSnap = captureSnapshot(normalizedReq.cwd);
    if (initSnap.code !== RESPONSE_CODES.OK || !initSnap.data) return initSnap;
    initialTreeSha = /** @type {any} */ (initSnap.data).treeSha;
  }

  // Compute baseline SHA-256 digests for protected eval assets.
  /** @type {Map<string, string> | null} */
  let beforeDigests = null;
  if ((evalCfg.protectedPaths?.length ?? 0) > 0) {
    try {
      beforeDigests = computeProtectedDigests(normalizedReq.cwd, evalCfg.protectedPaths);
    } catch (err) {
      return createEnvelope(RESPONSE_CODES.INVALID_REQUEST, 'failed to hash protected eval paths', {
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const runId = normalizedReq.runId ?? generateId('run');
  const registry = opts.registry ?? createDriverRegistry();
  const eventLog = createEventLog(config.logDir, runId);

  /** @type {ReturnType<typeof openLedger> | null} */
  let ledger = null;
  try {
    ledger = openLedger(opts.ledgerPath ?? null);
    ledger.recordRunStart({
      runId,
      cwd: normalizedReq.cwd,
      strategyMode: strategy.mode,
      initialTreeSha,
      metricName: metricCfg?.name ?? null,
      metricDirection: metricCfg?.direction ?? null,
      logPath: eventLog.logPath,
    });
  } catch (err) {
    if (ledger) {
      try {
        ledger.close();
      } catch {
        // Ignore close errors.
      }
    }
    return createEnvelope(RESPONSE_CODES.LEDGER_ERROR, 'failed to initialize ledger database', {
      runId,
      reason: err instanceof Error ? err.message : String(err),
    });
  }

  eventLog.append('flow_start', 'flow', {
    runId,
    cwd: normalizedReq.cwd,
    strategy,
    flowIds: flows.map((f) => f.id),
    initialTreeSha,
    enableSnapshot,
    promptLocale,
  });

  const runStartMs = Date.now();
  let bestTreeSha = initialTreeSha;
  /** @type {number | null} */
  let bestMetric = null;
  /** @type {string | null} */
  let bestSpanId = null;
  /** @type {string | null} */
  let currentParentSpanId = null;
  let windowPending = 0;
  let stageIdx = 0;
  /** @type {string | null} */
  let activeSessionId = null;
  /** @type {string | null} */
  let lastFeedback = null;
  /** @type {string | null} */
  let lastVerdictClass = null;

  /** @type {import('../contracts/schemas.js').OperatorSpan[]} */
  const spans = [];
  let finalStatus = 'completed';
  /** @type {string} */
  let stopReason = 'max_steps';
  let finalCode = RESPONSE_CODES.OK;
  let finalMessage = 'ok';
  let hasUnkeptWork = false;
  let finalStageKept = false;

  try {
    for (let stepIndex = 1; stepIndex <= strategy.maxSteps; stepIndex += 1) {
      if (opts.signal?.aborted) {
        finalStatus = 'stopped';
        stopReason = 'aborted';
        finalCode = RESPONSE_CODES.CLI_ABORTED;
        finalMessage = 'flow aborted by caller';
        break;
      }

      if (stepIndex > 1 && Date.now() - runStartMs >= strategy.timeboxMs) {
        stopReason = 'timebox';
        break;
      }

      const flowSpec = flows[Math.min(stageIdx, flows.length - 1)];
      const stepRes = await executeAtomicFlowStep({
        config,
        runId,
        stepIndex,
        flowSpec,
        evalConfig: evalCfg,
        cwd: normalizedReq.cwd,
        defaultProfileName,
        defaultModel,
        sessionId: strategy.reuseSession ? activeSessionId : null,
        enableSnapshot,
        beforeDigests,
        bestMetric,
        lastFeedback,
        lastVerdictClass,
        promptLocale,
        promptTemplates,
        signal: opts.signal ?? null,
        registry,
        eventLog,
      });

      if (stepRes.snapshotError) {
        finalStatus = 'failed';
        stopReason = 'snapshot_error';
        finalCode = stepRes.snapshotError.code;
        finalMessage = stepRes.snapshotError.message;
        break;
      }

      const verdict = /** @type {import('../contracts/schemas.js').EvalVerdict} */ (stepRes.verdict);
      const invokeData = /** @type {any} */ (stepRes.invokeEnvelope?.data ?? {});
      const spanId = makeSpanId(runId, stepIndex);
      const parentForThisStep = currentParentSpanId;

      /** @type {'keep' | 'window_hold' | 'reset' | 'quarantined' | 'stopped'} */
      let branchOutcome = 'reset';
      let needRestore = false;
      let terminateLoop = false;

      if (verdict.verdictClass === 'REWARD_HACKING_SUSPECTED') {
        branchOutcome = 'quarantined';
        needRestore = true;
        terminateLoop = true;
        finalStatus = 'tampered';
        stopReason = 'eval_tampered';
        finalCode = RESPONSE_CODES.EVAL_TAMPERED;
        finalMessage = verdict.summary;
      } else if (stepRes.aborted || opts.signal?.aborted) {
        branchOutcome = 'stopped';
        needRestore = true;
        terminateLoop = true;
        windowPending = 0;
        hasUnkeptWork = false;
        finalStatus = 'stopped';
        stopReason = 'aborted';
        finalCode = RESPONSE_CODES.CLI_ABORTED;
        finalMessage = 'flow aborted by caller';
      } else if (verdict.verdictClass === 'PASS' || verdict.verdictClass === 'PASS_IMPROVED') {
        branchOutcome = 'keep';
        bestTreeSha = stepRes.postTreeSha ?? bestTreeSha;
        if (verdict.metricValue !== null) bestMetric = verdict.metricValue;
        bestSpanId = spanId;
        currentParentSpanId = spanId;
        windowPending = 0;
        hasUnkeptWork = false;
        activeSessionId = invokeData.sessionId ?? activeSessionId;
        lastFeedback = verdict.summary;
        lastVerdictClass = verdict.verdictClass;

        if (stageIdx < flows.length - 1) {
          stageIdx += 1;
        } else {
          finalStageKept = true;
          if (isMetricTargetReached(bestMetric, metricCfg)) {
            stopReason = 'target_reached';
            terminateLoop = true;
          } else if (strategy.stopOnPass) {
            stopReason = 'passed';
            terminateLoop = true;
          }
        }
      } else {
        // Failed or regressed.
        lastFeedback = verdict.summary;
        lastVerdictClass = verdict.verdictClass;
        const canHoldInWindow =
          strategy.mode === 'window' &&
          windowPending + 1 < strategy.windowSize &&
          stepIndex < strategy.maxSteps;

        if (canHoldInWindow) {
          branchOutcome = 'window_hold';
          windowPending += 1;
          hasUnkeptWork = true;
          currentParentSpanId = spanId;
          activeSessionId = invokeData.sessionId ?? activeSessionId;
        } else {
          branchOutcome = 'reset';
          needRestore = true;
          windowPending = 0;
          hasUnkeptWork = false;
          currentParentSpanId = bestSpanId;
          activeSessionId = null;
        }
      }

      if (needRestore && enableSnapshot && bestTreeSha) {
        const restored = restoreSnapshot(normalizedReq.cwd, bestTreeSha);
        if (restored.code !== RESPONSE_CODES.OK) {
          finalStatus = 'failed';
          stopReason = 'snapshot_restore_error';
          finalCode = restored.code;
          finalMessage = restored.message;
          terminateLoop = true;
        }
      }

      /** @type {import('../contracts/schemas.js').OperatorSpan} */
      const span = {
        spanId,
        runId,
        parentSpanId: parentForThisStep,
        stepIndex,
        flowId: flowSpec.id,
        callId: stepRes.callId,
        profileName: invokeData.profileName ?? (flowSpec.profileName ?? defaultProfileName),
        model: invokeData.model ?? (flowSpec.model ?? defaultModel),
        preTreeSha: stepRes.preTreeSha,
        postTreeSha: stepRes.postTreeSha,
        branchOutcome,
        verdictClass: verdict.verdictClass,
        metricValue: verdict.metricValue,
        errorFingerprint: verdict.errorFingerprint,
        durationMs: stepRes.durationMs,
        totalTokens: invokeData.usage?.totalTokens ?? null,
        summary: verdict.summary,
        createdAt: new Date().toISOString(),
      };

      spans.push(span);
      ledger.recordSpan(span);
      eventLog.append('span_decision', stepRes.callId, {
        spanId,
        parentSpanId: parentForThisStep,
        stepIndex,
        branchOutcome,
        verdictClass: verdict.verdictClass,
        bestTreeSha,
        bestMetric,
      });

      if (terminateLoop) break;

      const diag = analyzePathology(spans, strategy);
      if (diag.shouldStop) {
        stopReason = diag.stopReason ?? 'watchdog';
        break;
      }
    }

    // Guarantee clean bestTreeSha workspace on exit if any unkept window work remains.
    if (hasUnkeptWork && enableSnapshot && bestTreeSha) {
      const restored = restoreSnapshot(normalizedReq.cwd, bestTreeSha);
      hasUnkeptWork = false;
      eventLog.append('span_decision', 'flow', {
        action: 'window_rollback',
        stopReason,
        bestTreeSha,
        restoredCode: restored.code,
      });
      if (restored.code !== RESPONSE_CODES.OK && finalCode === RESPONSE_CODES.OK) {
        finalStatus = 'failed';
        stopReason = 'snapshot_restore_error';
        finalCode = restored.code;
        finalMessage = restored.message;
      }
    }

    const keptCount = spans.filter((s) => s.branchOutcome === 'keep').length;
    const hasUnmetTarget = Boolean(
      metricCfg &&
        metricCfg.target !== null &&
        metricCfg.target !== undefined &&
        !isMetricTargetReached(bestMetric, metricCfg)
    );
    if (finalCode === RESPONSE_CODES.OK) {
      const passedNaturally = stopReason === 'passed' || stopReason === 'target_reached';
      const climbedWithImprovement = finalStageKept && !hasUnmetTarget;
      if (passedNaturally || climbedWithImprovement) {
        finalStatus = 'completed';
        finalCode = RESPONSE_CODES.OK;
        finalMessage = 'ok';
      } else {
        finalStatus = 'stopped';
        finalCode = RESPONSE_CODES.FLOW_STOPPED_BY_WATCHDOG;
        finalMessage =
          keptCount > 0
            ? `flow stopped (${stopReason}) before completing all stages or metric target`
            : `flow stopped (${stopReason}) without passing`;
      }
    }

    ledger.recordRunFinish({
      runId,
      status: finalStatus,
      stopReason,
      bestTreeSha,
    });

    const hydrated = ledger.getRunWithSpans(runId);
    /** @type {string | null} */
    let exportedReportPath = null;
    if (opts.exportReport && hydrated) {
      const targetReport = opts.reportPath ?? path.join(eventLog.runDir, 'report.html');
      const rptRes = writeRunReportHtml(hydrated.run, hydrated.spans, targetReport);
      if (rptRes.code === RESPONSE_CODES.OK && rptRes.data) {
        exportedReportPath = /** @type {any} */ (rptRes.data).reportPath;
      } else if (finalCode === RESPONSE_CODES.OK) {
        finalCode = rptRes.code;
        finalMessage = rptRes.message;
      }
    }

    eventLog.append('flow_end', 'flow', {
      runId,
      code: finalCode,
      status: finalStatus,
      stopReason,
      bestTreeSha,
      bestMetric,
      totalSteps: spans.length,
      keptCount,
      reportPath: exportedReportPath,
    });

    return createEnvelope(finalCode, finalMessage, {
      ...(hydrated ? hydrated.run : { runId, status: finalStatus, stopReason, bestTreeSha }),
      spans: hydrated ? hydrated.spans : spans,
      logPath: eventLog.logPath,
      ledgerPath: ledger.ledgerPath,
      reportPath: exportedReportPath,
    });
  } catch (err) {
    if (hasUnkeptWork && enableSnapshot && bestTreeSha) {
      try {
        restoreSnapshot(normalizedReq.cwd, bestTreeSha);
      } catch {
        // Best-effort cleanup on unexpected error.
      }
    }
    try {
      ledger.recordRunFinish({
        runId,
        status: 'failed',
        stopReason: 'internal_error',
        bestTreeSha,
      });
    } catch {
      // Ignore secondary ledger failure.
    }
    const errCode = /** @type {any} */ (err)?.code;
    const isSqliteErr = typeof errCode === 'string' && errCode.startsWith('ERR_SQLITE');
    return createEnvelope(
      isSqliteErr ? RESPONSE_CODES.LEDGER_ERROR : RESPONSE_CODES.INTERNAL_ERROR,
      isSqliteErr ? 'ledger write failed during flow execution' : 'unexpected error during flow execution',
      {
        runId,
        reason: err instanceof Error ? err.message : String(err),
      }
    );
  } finally {
    try {
      ledger.close();
    } catch {
      // Ignore close errors.
    }
  }
}
