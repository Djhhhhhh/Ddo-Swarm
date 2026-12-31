import path from 'node:path';
import {
  DEFAULT_FLOW_MAX_STEPS,
  DEFAULT_FLOW_TIMEBOX_MS,
  DEFAULT_MAX_CONSECUTIVE_SAME_ERROR,
  DEFAULT_MAX_NO_CHANGE_STEPS,
  DEFAULT_MAX_RECOVERY_ATTEMPTS,
  DEFAULT_WINDOW_SIZE,
  RESPONSE_CODES,
  createEnvelope,
} from '../contracts/schemas.js';
import { validateFlowRunRequest } from '../contracts/validate.js';
import { analyzePathology } from '../diag/pathology.js';
import { openLedger } from '../ledger/db.js';
import { createEventLog } from '../log/event-log.js';
import { renderPromptTemplate, resolvePromptCatalog } from '../prompts/catalog.js';
import { createDriverRegistry } from '../provider/registry.js';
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
 * Build deterministic corrective guidance when the watchdog triggers an in-run recovery.
 * @param {'no_change_loop' | 'repeated_error' | 'tree_cycle' | string} reason
 * @param {{
 *   driverWarning: string | null,
 *   fromProfile: string,
 *   toProfile: string,
 * }} ctx
 * @returns {string}
 */
function buildRecoveryGuidance(reason, ctx) {
  const lines = [];
  if (reason === 'no_change_loop') {
    lines.push(
      '看门狗检测到连续多步未对代码仓产生任何文件修改（no_change_loop）。已清理上一轮会话上下文并回挂到最近健康检查点。'
    );
    lines.push('请勿重复只读探测或调用受限命令；请立即直接创建或编辑目标源码文件，使其满足验收要求。');
  } else if (reason === 'repeated_error') {
    lines.push(
      '看门狗检测到连续多步触发完全相同的错误指纹（repeated_error）。已清理上一轮会话上下文并回挂到最近健康检查点。'
    );
    lines.push('请放弃此前重复失败的修法，重新审视报错根因并采用明显不同的实现路径。');
  } else if (reason === 'tree_cycle') {
    lines.push(
      '看门狗检测到代码树哈希回到此前已被拒绝的失败版本（tree_cycle）。已回挂到最近健康检查点。'
    );
    lines.push('请避免回退到已验证失败的改法，基于当前基线尝试全新的修复思路。');
  } else {
    lines.push(`看门狗触发同 Run 纠偏恢复（${reason}），请切换排查与实现策略。`);
  }

  if (ctx.fromProfile !== ctx.toProfile) {
    lines.push(`已自动切换执行配置：${ctx.fromProfile} → ${ctx.toProfile}。`);
  }
  if (ctx.driverWarning) {
    lines.push(`上一轮环境/驱动警告：${ctx.driverWarning}`);
  }
  return lines.join('\n');
}

/**
 * Compose enriched feedback for the next step without mutating the raw eval verdict summary.
 * @param {string} baseSummary
 * @param {{
 *   treeUnchanged: boolean,
 *   driverWarning: string | null,
 *   promptTemplates: Record<string, string>,
 * }} ctx
 * @returns {string}
 */
function composeStepFeedback(baseSummary, ctx) {
  const parts = [baseSummary];
  if (ctx.treeUnchanged) {
    parts.push(renderPromptTemplate(ctx.promptTemplates['dispatch.noChangeHint']));
  }
  if (ctx.driverWarning) {
    parts.push(
      renderPromptTemplate(ctx.promptTemplates['dispatch.driverWarningHint'], {
        warning: ctx.driverWarning,
      })
    );
  }
  return parts.filter(Boolean).join('\n\n');
}

/**
 * Infer multi-stage progression from previously persisted spans when resuming a run.
 * @param {import('../contracts/schemas.js').OperatorSpan[]} existingSpans
 * @param {import('../contracts/schemas.js').AtomicFlowSpec[]} flows
 * @returns {{ stageIdx: number, finalStageKept: boolean }}
 */
function hydrateStageProgress(existingSpans, flows) {
  let stageIdx = 0;
  let finalStageKept = false;
  for (const sp of existingSpans) {
    if (sp.branchOutcome !== 'keep') continue;
    const expectedFlow = flows[Math.min(stageIdx, flows.length - 1)];
    if (sp.flowId === expectedFlow.id) {
      if (stageIdx < flows.length - 1) {
        stageIdx += 1;
      } else {
        finalStageKept = true;
      }
    }
  }
  return { stageIdx, finalStageKept };
}

/**
 * Code-First Tree-Aware Deterministic State Machine (width=1).
 * Orchestrates single or multi-stage AtomicFlows with lossless Git snapshot/restore,
 * external anti-cheating verification, ratchet/window strategies, bounded in-run watchdog
 * recovery, in-place resume on existing runId, and node:sqlite WAL ledger.
 *
 * @param {{
 *   config: import('../contracts/schemas.js').SwarmConfig,
 *   configPath?: string | null,
 *   request: import('../contracts/schemas.js').FlowRunRequest,
 *   ledgerPath?: string | null,
 *   signal?: AbortSignal | null,
 *   registry?: ReturnType<typeof createDriverRegistry>,
 * }} opts
 * @returns {Promise<import('../contracts/schemas.js').ResponseEnvelope>}
 */
export async function runFlow(opts) {
  const { config, request } = opts;
  const requestedResumeId =
    typeof request?.resumeRunId === 'string' && request.resumeRunId.trim().length > 0
      ? request.resumeRunId.trim()
      : null;

  // When resuming without an explicit cwd, inherit the recorded cwd from ledger before validation.
  let inheritedResumeCwd = null;
  if (requestedResumeId && request?.cwd === undefined) {
    let peekLedger = null;
    try {
      peekLedger = openLedger(opts.ledgerPath ?? null, { readOnly: true });
      const existingPeek = peekLedger.getRunWithSpans(requestedResumeId);
      if (existingPeek?.run?.cwd) {
        inheritedResumeCwd = existingPeek.run.cwd;
      }
    } catch {
      // Fall through to full ledger validation below.
    } finally {
      if (peekLedger) {
        try {
          peekLedger.close();
        } catch {
          // Ignore close error.
        }
      }
    }
  }

  const rawCwd = request?.cwd ?? inheritedResumeCwd ?? undefined;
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

  const resumeRunId = normalizedReq.resumeRunId ? normalizedReq.resumeRunId.trim() : null;
  const resetToBest = normalizedReq.resetToBest === true;
  const defaultProfileName = normalizedReq.profileName ?? config.activeProfile;
  const defaultModel = normalizedReq.model ?? null;
  const flows = normalizedReq.flows ? normalizedReq.flows : [/** @type {any} */ (normalizedReq.flow)];
  const fallbackProfiles = Array.isArray(normalizedReq.strategy?.fallbackProfiles)
    ? [...normalizedReq.strategy.fallbackProfiles]
    : [];

  // Validate all referenced profiles (primary, stage overrides, and fallback profiles) upfront.
  const profilesToValidate = new Set([defaultProfileName, ...fallbackProfiles]);
  for (const fl of flows) {
    profilesToValidate.add(fl.profileName ?? defaultProfileName);
  }
  for (const pName of profilesToValidate) {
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
    maxRecoveryAttempts:
      normalizedReq.strategy?.maxRecoveryAttempts ?? DEFAULT_MAX_RECOVERY_ATTEMPTS,
    fallbackProfiles,
    stopOnPass:
      normalizedReq.strategy?.stopOnPass !== undefined
        ? normalizedReq.strategy.stopOnPass
        : !metricCfg,
    reuseSession: normalizedReq.strategy?.reuseSession ?? false,
  };

  /** @type {ReturnType<typeof openLedger> | null} */
  let ledger = null;
  try {
    ledger = openLedger(opts.ledgerPath ?? null);
  } catch (err) {
    return createEnvelope(RESPONSE_CODES.LEDGER_ERROR, 'failed to initialize ledger database', {
      runId: resumeRunId ?? normalizedReq.runId ?? null,
      reason: err instanceof Error ? err.message : String(err),
    });
  }

  /**
   * Close ledger helper for pre-loop early returns.
   */
  const closeLedgerQuietly = () => {
    if (ledger) {
      try {
        ledger.close();
      } catch {
        // Ignore close errors.
      }
      ledger = null;
    }
  };

  /** @type {{ run: Record<string, any>, spans: import('../contracts/schemas.js').OperatorSpan[] } | null} */
  let existingBundle = null;
  if (resumeRunId) {
    existingBundle = ledger.getRunWithSpans(resumeRunId);
    if (!existingBundle) {
      closeLedgerQuietly();
      return createEnvelope(RESPONSE_CODES.FILE_NOT_FOUND, `run not found for resume: ${resumeRunId}`, {
        resumeRunId,
      });
    }
    if (existingBundle.run.status === 'running') {
      closeLedgerQuietly();
      return createEnvelope(
        RESPONSE_CODES.INVALID_REQUEST,
        `cannot resume a run that is currently running: ${resumeRunId}`,
        { resumeRunId, status: existingBundle.run.status }
      );
    }
    if (existingBundle.run.status === 'tampered') {
      closeLedgerQuietly();
      return createEnvelope(
        RESPONSE_CODES.EVAL_TAMPERED,
        `cannot resume a tampered run: ${resumeRunId}`,
        { resumeRunId, status: existingBundle.run.status, stopReason: existingBundle.run.stopReason }
      );
    }
    if (path.resolve(existingBundle.run.cwd) !== normalizedReq.cwd) {
      closeLedgerQuietly();
      return createEnvelope(
        RESPONSE_CODES.INVALID_REQUEST,
        `resume cwd mismatch: run ${resumeRunId} belongs to ${existingBundle.run.cwd}`,
        { resumeRunId, expectedCwd: existingBundle.run.cwd, actualCwd: normalizedReq.cwd }
      );
    }
  }

  // Pre-flight Git check & baseline snapshot.
  /** @type {string | null} */
  let initialTreeSha = null;
  /** @type {string | null} */
  let resumeBaselineTreeSha = null;
  let workspaceModifiedExternally = false;

  if (enableSnapshot) {
    const gitCheck = ensureGitRepo(normalizedReq.cwd);
    if (gitCheck.code !== RESPONSE_CODES.OK) {
      closeLedgerQuietly();
      return gitCheck;
    }
    const initSnap = captureSnapshot(normalizedReq.cwd);
    if (initSnap.code !== RESPONSE_CODES.OK || !initSnap.data) {
      closeLedgerQuietly();
      return initSnap;
    }
    const currentTreeSha = /** @type {any} */ (initSnap.data).treeSha;

    if (existingBundle) {
      const priorBestTreeSha = existingBundle.run.bestTreeSha ?? existingBundle.run.initialTreeSha ?? null;
      initialTreeSha = existingBundle.run.initialTreeSha ?? currentTreeSha;
      if (resetToBest && priorBestTreeSha && currentTreeSha !== priorBestTreeSha) {
        const restored = restoreSnapshot(normalizedReq.cwd, priorBestTreeSha);
        if (restored.code !== RESPONSE_CODES.OK) {
          closeLedgerQuietly();
          return restored;
        }
        resumeBaselineTreeSha = priorBestTreeSha;
      } else {
        // Option 2A default: preserve external manual workspace edits as the new resume baseline.
        resumeBaselineTreeSha = currentTreeSha;
        workspaceModifiedExternally = Boolean(priorBestTreeSha && currentTreeSha !== priorBestTreeSha);
      }
    } else {
      initialTreeSha = currentTreeSha;
      resumeBaselineTreeSha = currentTreeSha;
    }
  } else if (existingBundle) {
    initialTreeSha = existingBundle.run.initialTreeSha ?? null;
    resumeBaselineTreeSha = existingBundle.run.bestTreeSha ?? initialTreeSha;
  }

  // Compute baseline SHA-256 digests for protected eval assets (after optional resetToBest).
  /** @type {Map<string, string> | null} */
  let beforeDigests = null;
  if ((evalCfg.protectedPaths?.length ?? 0) > 0) {
    try {
      beforeDigests = computeProtectedDigests(normalizedReq.cwd, evalCfg.protectedPaths);
    } catch (err) {
      closeLedgerQuietly();
      return createEnvelope(RESPONSE_CODES.INVALID_REQUEST, 'failed to hash protected eval paths', {
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const runId = resumeRunId ?? normalizedReq.runId ?? generateId('run');
  const registry = opts.registry ?? createDriverRegistry();
  const eventLog = createEventLog(config.logDir, runId);

  /** @type {import('../contracts/schemas.js').OperatorSpan[]} */
  const spans = existingBundle ? [...existingBundle.spans] : [];
  const maxExistingStep = spans.reduce((m, s) => Math.max(m, s.stepIndex), 0);
  const lastKeptSpan = [...spans].reverse().find((s) => s.branchOutcome === 'keep') ?? null;
  const lastExistingSpan = spans.length > 0 ? spans[spans.length - 1] : null;
  const stageProgress = existingBundle
    ? hydrateStageProgress(spans, flows)
    : { stageIdx: 0, finalStageKept: false };

  let bestTreeSha = resumeBaselineTreeSha;
  /** @type {number | null} */
  let bestMetric = existingBundle ? (existingBundle.run.bestMetric ?? null) : null;
  /** @type {string | null} */
  let bestSpanId = lastKeptSpan?.spanId ?? null;
  /** @type {string | null} */
  let currentParentSpanId = bestSpanId;
  let windowPending = 0;
  let stageIdx = stageProgress.stageIdx;
  let finalStageKept = stageProgress.finalStageKept;
  /** @type {string | null} */
  let activeSessionId = null;
  /** @type {string | null} */
  let lastFeedback = lastExistingSpan?.summary ?? null;
  /** @type {string | null} */
  let lastVerdictClass = lastExistingSpan?.verdictClass ?? null;
  let windowStartIndex = spans.length;
  let recoveryAttempts = 0;
  /** @type {string | null} */
  let activeRecoveryProfile = null;
  /** @type {{ attempt: number, maxAttempts: number, reason: string, guidance: string } | null} */
  let pendingRecoveryContext = null;
  let pendingIsResumedStep = Boolean(existingBundle);
  /** @type {string | null} */
  let pendingResumeGuidance =
    existingBundle && normalizedReq.resumeGuidance ? normalizedReq.resumeGuidance.trim() : null;

  try {
    if (existingBundle) {
      ledger.recordRunResume({
        runId,
        strategyMode: strategy.mode,
        bestTreeSha,
        metricName: metricCfg?.name ?? null,
        metricDirection: metricCfg?.direction ?? null,
      });
    } else {
      ledger.recordRunStart({
        runId,
        cwd: normalizedReq.cwd,
        strategyMode: strategy.mode,
        initialTreeSha,
        metricName: metricCfg?.name ?? null,
        metricDirection: metricCfg?.direction ?? null,
        logPath: eventLog.logPath,
      });
    }
  } catch (err) {
    closeLedgerQuietly();
    return createEnvelope(RESPONSE_CODES.LEDGER_ERROR, 'failed to record run start/resume in ledger', {
      runId,
      reason: err instanceof Error ? err.message : String(err),
    });
  }

  if (existingBundle) {
    eventLog.append('flow_resume', 'flow', {
      runId,
      cwd: normalizedReq.cwd,
      resumedFromStep: maxExistingStep,
      priorStatus: existingBundle.run.status,
      priorStopReason: existingBundle.run.stopReason ?? null,
      bestSpanId,
      bestTreeSha,
      resetToBest,
      workspaceModifiedExternally,
      guidance: pendingResumeGuidance,
      strategy,
      flowIds: flows.map((f) => f.id),
      enableSnapshot,
      promptLocale,
    });
  } else {
    eventLog.append('flow_start', 'flow', {
      runId,
      cwd: normalizedReq.cwd,
      strategy,
      flowIds: flows.map((f) => f.id),
      initialTreeSha,
      enableSnapshot,
      promptLocale,
    });
  }

  const runStartMs = Date.now();
  let finalStatus = 'completed';
  /** @type {string} */
  let stopReason = 'max_steps';
  let finalCode = RESPONSE_CODES.OK;
  let finalMessage = 'ok';
  let hasUnkeptWork = false;
  let keptInThisInvocation = 0;

  try {
    for (let executed = 1; executed <= strategy.maxSteps; executed += 1) {
      const stepIndex = maxExistingStep + executed;

      if (opts.signal?.aborted) {
        finalStatus = 'stopped';
        stopReason = 'aborted';
        finalCode = RESPONSE_CODES.CLI_ABORTED;
        finalMessage = 'flow aborted by caller';
        break;
      }

      if (executed > 1 && Date.now() - runStartMs >= strategy.timeboxMs) {
        stopReason = 'timebox';
        break;
      }

      const flowSpec = flows[Math.min(stageIdx, flows.length - 1)];
      const stepRecoveryCtx = pendingRecoveryContext;
      const stepIsResumed = pendingIsResumedStep;
      const stepResumeGuidance = pendingResumeGuidance;
      pendingRecoveryContext = null;
      pendingIsResumedStep = false;
      pendingResumeGuidance = null;

      const stepRes = await executeAtomicFlowStep({
        config,
        runId,
        stepIndex,
        flowSpec,
        evalConfig: evalCfg,
        cwd: normalizedReq.cwd,
        defaultProfileName,
        defaultModel,
        profileNameOverride: activeRecoveryProfile,
        sessionId: strategy.reuseSession ? activeSessionId : null,
        enableSnapshot,
        beforeDigests,
        bestMetric,
        lastFeedback,
        lastVerdictClass,
        recoveryContext: stepRecoveryCtx,
        isResumedStep: stepIsResumed,
        resumeGuidance: stepResumeGuidance,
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
        keptInThisInvocation += 1;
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
        // Failed or regressed: enrich next-step feedback with zero-change and driver warning hints.
        lastFeedback = composeStepFeedback(verdict.summary, {
          treeUnchanged: Boolean(stepRes.treeUnchanged),
          driverWarning: stepRes.driverWarning ?? null,
          promptTemplates,
        });
        lastVerdictClass = verdict.verdictClass;
        const canHoldInWindow =
          strategy.mode === 'window' &&
          windowPending + 1 < strategy.windowSize &&
          executed < strategy.maxSteps;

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

      const effectiveStepProfile =
        invokeData.profileName ?? activeRecoveryProfile ?? (flowSpec.profileName ?? defaultProfileName);

      /** @type {import('../contracts/schemas.js').OperatorSpan} */
      const span = {
        spanId,
        runId,
        parentSpanId: parentForThisStep,
        stepIndex,
        flowId: flowSpec.id,
        callId: stepRes.callId,
        profileName: effectiveStepProfile,
        model: invokeData.model ?? (activeRecoveryProfile ? null : (flowSpec.model ?? defaultModel)),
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

      const diag = analyzePathology(spans, {
        maxConsecutiveSameError: strategy.maxConsecutiveSameError,
        maxNoChangeSteps: strategy.maxNoChangeSteps,
        windowStartIndex,
      });
      if (diag.shouldStop) {
        const reason = diag.stopReason ?? 'watchdog';
        const canRecoverInRun =
          recoveryAttempts < strategy.maxRecoveryAttempts && executed < strategy.maxSteps;
        if (canRecoverInRun) {
          recoveryAttempts += 1;
          windowStartIndex = spans.length;
          activeSessionId = null;
          windowPending = 0;
          hasUnkeptWork = false;
          currentParentSpanId = bestSpanId;

          const fromProfile = effectiveStepProfile;
          let toProfile = fromProfile;
          if (strategy.fallbackProfiles.length > 0) {
            toProfile =
              strategy.fallbackProfiles[(recoveryAttempts - 1) % strategy.fallbackProfiles.length];
            activeRecoveryProfile = toProfile;
          }

          const guidance = buildRecoveryGuidance(reason, {
            driverWarning: stepRes.driverWarning ?? null,
            fromProfile,
            toProfile,
          });
          pendingRecoveryContext = {
            attempt: recoveryAttempts,
            maxAttempts: strategy.maxRecoveryAttempts,
            reason,
            guidance,
          };

          eventLog.append('watchdog_recovery', 'flow', {
            attempt: recoveryAttempts,
            maxAttempts: strategy.maxRecoveryAttempts,
            stopReason: reason,
            pathologyFlags: diag.pathologyFlags,
            fromProfile,
            toProfile,
            parentSpanId: bestSpanId,
            guidance,
          });
          continue;
        }

        stopReason = reason;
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
      const climbedWithImprovement =
        finalStageKept && !hasUnmetTarget && (existingBundle ? keptInThisInvocation > 0 : true);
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

    eventLog.append('flow_end', 'flow', {
      runId,
      code: finalCode,
      status: finalStatus,
      stopReason,
      bestTreeSha,
      bestMetric,
      totalSteps: spans.length,
      keptCount,
      recoveryAttempts,
      resumed: Boolean(existingBundle),
    });

    return createEnvelope(finalCode, finalMessage, {
      ...(hydrated ? hydrated.run : { runId, status: finalStatus, stopReason, bestTreeSha }),
      spans: hydrated ? hydrated.spans : spans,
      logPath: eventLog.logPath,
      ledgerPath: ledger.ledgerPath,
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
    closeLedgerQuietly();
  }
}
