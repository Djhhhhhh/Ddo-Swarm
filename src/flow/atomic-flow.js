import { DEFAULT_PROMPT_LOCALE, RESPONSE_CODES } from '../contracts/schemas.js';
import { getDefaultPromptTemplates, renderPromptTemplate } from '../prompts/catalog.js';
import { generateId, runOnce } from '../runner/run-once.js';
import { captureSnapshot } from '../snapshot/git-snap.js';
import { computeErrorFingerprint, runEvalGate, verifyProtectedDigests } from '../verifier/eval-gate.js';
import { resolveWorkerIdentity } from './lead-agent.js';
import { runIndependentReview } from './reviewer-agent.js';

const MAX_META_TEXT = 1024;

/**
 * Truncate metadata string so call_start records stay compact.
 * @param {string} text
 * @param {number} [limit]
 * @returns {string}
 */
function truncateMetaText(text, limit = MAX_META_TEXT) {
  const trimmed = String(text).trim();
  if (trimmed.length <= limit) return trimmed;
  return `${trimmed.slice(0, limit)}…`;
}

/**
 * Compose a standardized sub-agent dispatch TaskInput from an AtomicFlowSpec
 * plus structured objective feedback from previous steps using configurable templates
 * (defaulting to builtin zh-CN).
 * 100% native and physically isolated from Ddo-Code-Flow.
 *
 * @param {import('../contracts/schemas.js').AtomicFlowSpec} flowSpec
 * @param {{
 *   stepIndex: number,
 *   workerAgent?: import('../contracts/schemas.js').AgentIdentity | null,
 *   bestMetric: number | null,
 *   metricName: string | null,
 *   metricDirection: string | null,
 *   lastFeedback: string | null,
 *   lastVerdictClass: string | null,
 *   recoveryContext?: { attempt: number, maxAttempts: number, reason: string, guidance: string } | null,
 *   resumeGuidance?: string | null,
 * }} ctx
 * @param {Record<string, string> | null} [promptTemplates]
 * @returns {import('../contracts/schemas.js').TaskInput}
 */
export function buildDispatchedTaskInput(flowSpec, ctx, promptTemplates = null) {
  const tpl = promptTemplates ?? getDefaultPromptTemplates();
  const flowTitle = flowSpec.name || flowSpec.id;
  const blocks = [];
  blocks.push(
    renderPromptTemplate(tpl['dispatch.header'], {
      flowTitle,
      flowId: flowSpec.id,
      stepIndex: ctx.stepIndex,
    })
  );

  if (ctx.workerAgent && tpl['dispatch.agentIdentitySection']) {
    const specialtyLine = ctx.workerAgent.specialty
      ? `\n- 专长方向：${ctx.workerAgent.specialty}`
      : '';
    blocks.push(
      renderPromptTemplate(tpl['dispatch.agentIdentitySection'], {
        agentName: ctx.workerAgent.agentName,
        agentId: ctx.workerAgent.agentId,
        agentRole: ctx.workerAgent.agentRole,
        assignedBy: ctx.workerAgent.assignedBy ?? 'user-spec',
        specialtyLine,
      })
    );
  }

  blocks.push(flowSpec.prompt);

  if (Array.isArray(flowSpec.rules) && flowSpec.rules.length > 0) {
    blocks.push(
      renderPromptTemplate(tpl['dispatch.rulesSection'], {
        rules: flowSpec.rules.map((r) => `- ${r}`).join('\n'),
      })
    );
  }

  if (ctx.metricName) {
    const metricDirectionLabel =
      ctx.metricDirection === 'higher_is_better'
        ? renderPromptTemplate(tpl['dispatch.metricDirectionHigher'])
        : ctx.metricDirection === 'lower_is_better'
          ? renderPromptTemplate(tpl['dispatch.metricDirectionLower'])
          : (ctx.metricDirection ?? '');
    const bestMetricLabel =
      ctx.bestMetric !== null
        ? String(ctx.bestMetric)
        : renderPromptTemplate(tpl['dispatch.metricNone']);
    blocks.push(
      renderPromptTemplate(tpl['dispatch.metricSection'], {
        metricName: ctx.metricName,
        metricDirection: metricDirectionLabel,
        bestMetric: bestMetricLabel,
      })
    );
  }

  if (ctx.lastFeedback) {
    blocks.push(
      renderPromptTemplate(tpl['dispatch.feedbackSection'], {
        verdictClass:
          ctx.lastVerdictClass ?? renderPromptTemplate(tpl['dispatch.priorVerdictFallback']),
        feedback: ctx.lastFeedback,
      })
    );
  }

  if (ctx.recoveryContext) {
    blocks.push(
      renderPromptTemplate(tpl['dispatch.recoverySection'], {
        attempt: ctx.recoveryContext.attempt,
        maxAttempts: ctx.recoveryContext.maxAttempts,
        reason: ctx.recoveryContext.reason,
        guidance: ctx.recoveryContext.guidance,
      })
    );
  }

  if (ctx.resumeGuidance) {
    blocks.push(
      renderPromptTemplate(tpl['dispatch.resumeSection'], {
        guidance: ctx.resumeGuidance,
      })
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
 *   primaryMetric?: import('../contracts/schemas.js').MetricConfig | null,
 *   workerAgent?: import('../contracts/schemas.js').AgentIdentity | null,
 *   leadAgentId?: string | null,
 *   runGoal?: string | null,
 *   reviewerConfig?: import('../contracts/schemas.js').ReviewerConfig | null,
 *   cwd: string,
 *   defaultProfileName: string,
 *   defaultModel: string | null,
 *   profileNameOverride?: string | null,
 *   sessionId: string | null,
 *   enableSnapshot: boolean,
 *   beforeDigests: Map<string, string> | null,
 *   bestMetric: number | null,
 *   bestDimMetrics?: Map<string, number> | null,
 *   lastFeedback: string | null,
 *   lastVerdictClass: string | null,
 *   recoveryContext?: { attempt: number, maxAttempts: number, reason: string, guidance: string } | null,
 *   isResumedStep?: boolean,
 *   resumeGuidance?: string | null,
 *   promptLocale?: string | null,
 *   promptTemplates?: Record<string, string> | null,
 *   signal: AbortSignal | null,
 *   registry: any,
 *   eventLog: ReturnType<import('../log/event-log.js').createEventLog>,
 * }} opts
 */
export async function executeAtomicFlowStep(opts) {
  const startMs = Date.now();
  const callId = generateId('call');
  const stageDefaultProfile = opts.flowSpec.profileName ?? opts.defaultProfileName;
  const profileName = opts.profileNameOverride ?? stageDefaultProfile;
  const profileSwitched = Boolean(opts.profileNameOverride && opts.profileNameOverride !== stageDefaultProfile);
  const model = profileSwitched ? null : (opts.flowSpec.model ?? opts.defaultModel ?? null);
  const tpl = opts.promptTemplates ?? getDefaultPromptTemplates();
  const promptLocale = opts.promptLocale ?? DEFAULT_PROMPT_LOCALE;
  const workerAgent =
    opts.workerAgent ?? resolveWorkerIdentity(opts.flowSpec, opts.leadAgentId ?? 'user-spec');
  const activeMetricCfg = opts.primaryMetric ?? opts.evalConfig.metric ?? null;

  /** @type {string | null} */
  let preTreeSha = null;
  if (opts.enableSnapshot) {
    const preSnap = captureSnapshot(opts.cwd);
    if (preSnap.code !== RESPONSE_CODES.OK || !preSnap.data) {
      return {
        snapshotError: preSnap,
        callId,
        workerAgent,
        preTreeSha: null,
        postTreeSha: null,
        invokeEnvelope: null,
        verdict: null,
        durationMs: Date.now() - startMs,
      };
    }
    preTreeSha = /** @type {any} */ (preSnap.data).treeSha;
  }

  const taskInput = buildDispatchedTaskInput(
    opts.flowSpec,
    {
      stepIndex: opts.stepIndex,
      workerAgent,
      bestMetric: opts.bestMetric,
      metricName: activeMetricCfg?.name ?? null,
      metricDirection: activeMetricCfg?.direction ?? null,
      lastFeedback: opts.lastFeedback,
      lastVerdictClass: opts.lastVerdictClass,
      recoveryContext: opts.recoveryContext ?? null,
      resumeGuidance: opts.resumeGuidance ?? null,
    },
    tpl
  );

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
    promptTemplates: tpl,
    metadata: {
      flowId: opts.flowSpec.id,
      flowTitle: opts.flowSpec.name || opts.flowSpec.id,
      flowGoal: truncateMetaText(opts.flowSpec.prompt),
      agentId: workerAgent.agentId,
      agentRole: workerAgent.agentRole,
      agentName: workerAgent.agentName,
      assignedBy: workerAgent.assignedBy ?? null,
      priorFeedback: opts.lastFeedback ? truncateMetaText(opts.lastFeedback) : null,
      isRecoveryStep: Boolean(opts.recoveryContext),
      recoveryReason: opts.recoveryContext?.reason ?? null,
      isResumedStep: Boolean(opts.isResumedStep),
      resumeGuidance: opts.resumeGuidance ? truncateMetaText(opts.resumeGuidance) : null,
      promptLocale,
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
        workerAgent,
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
    agentId: workerAgent.agentId,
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
      bestDimMetrics: opts.bestDimMetrics ?? null,
      signal: opts.signal,
      promptTemplates: tpl,
    });
  } else {
    // Synchronously verify protected digests (zero subprocess overhead) before classifying as driver/env failure.
    const protectedPaths = opts.evalConfig.protectedPaths ?? [];
    const tamperCheck =
      opts.beforeDigests && protectedPaths.length > 0
        ? verifyProtectedDigests(opts.cwd, protectedPaths, opts.beforeDigests)
        : { ok: true, tamperedPaths: [] };

    const dimList = Array.isArray(opts.evalConfig.dimensions) ? opts.evalConfig.dimensions : null;
    if (!tamperCheck.ok) {
      const summary = renderPromptTemplate(tpl['eval.tamperedOnDriverFailure'], {
        paths: tamperCheck.tamperedPaths.join(', '),
      });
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
        dimensionResults: dimList
          ? dimList.map((d) => ({
              id: d.id,
              name: d.name,
              kind: d.kind,
              blocking: d.blocking !== undefined ? d.blocking : d.kind !== 'llm_judge',
              status: 'tampered',
              summary,
            }))
          : null,
      };
    } else {
      const errMsg = renderPromptTemplate(tpl['eval.driverError'], {
        code: invokeEnvelope.code,
        message: invokeEnvelope.message,
      });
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
        dimensionResults: dimList
          ? dimList.map((d) => ({
              id: d.id,
              name: d.name,
              kind: d.kind,
              blocking: d.blocking !== undefined ? d.blocking : d.kind !== 'llm_judge',
              status: d.kind === 'llm_judge' ? 'skipped' : 'fail',
              summary: d.kind === 'llm_judge' ? '驱动执行异常，已短路跳过独立评审' : errMsg,
            }))
          : null,
      };
    }
  }

  opts.eventLog.append('span_eval', callId, {
    stepIndex: opts.stepIndex,
    flowId: opts.flowSpec.id,
    agentId: workerAgent.agentId,
    verdictClass: verdict.verdictClass,
    evalDigestOk: verdict.evalDigestOk,
    tamperedPaths: verdict.tamperedPaths,
    exitCode: verdict.exitCode,
    metricValue: verdict.metricValue,
    errorFingerprint: verdict.errorFingerprint,
    summary: verdict.summary,
    dimensionResults: verdict.dimensionResults ?? null,
  });

  // Cascade Stage 2: Independent Reviewer Agent ONLY runs when ALL host hard gates passed
  // and the task defines at least one `llm_judge` dimension. Never overrides hard failures/tamper.
  const hardPassed =
    invokeEnvelope.code === RESPONSE_CODES.OK &&
    (verdict.verdictClass === 'PASS' || verdict.verdictClass === 'PASS_IMPROVED');
  const judgeDims = Array.isArray(opts.evalConfig.dimensions)
    ? opts.evalConfig.dimensions.filter((d) => d.kind === 'llm_judge')
    : [];

  let reviewTokens = 0;
  if (hardPassed && judgeDims.length > 0 && !opts.signal?.aborted) {
    const reviewRes = await runIndependentReview({
      config: opts.config,
      runId: opts.runId,
      stepIndex: opts.stepIndex,
      workerCallId: callId,
      workerAgent,
      leadAgentId: opts.leadAgentId ?? null,
      goal: opts.runGoal || opts.flowSpec.prompt,
      cwd: opts.cwd,
      preTreeSha,
      postTreeSha,
      hardSummary: verdict.summary,
      judgeDimensions: judgeDims,
      reviewerConfig: opts.reviewerConfig ?? null,
      defaultProfileName: opts.defaultProfileName,
      defaultModel: opts.defaultModel,
      promptTemplates: tpl,
      signal: opts.signal,
      registry: opts.registry,
      eventLog: opts.eventLog,
    });

    if (typeof reviewRes.totalTokens === 'number' && Number.isFinite(reviewRes.totalTokens)) {
      reviewTokens = reviewRes.totalTokens;
    }

    const reviewById = new Map(reviewRes.results.map((r) => [r.id, r]));
    if (Array.isArray(verdict.dimensionResults)) {
      verdict.dimensionResults = verdict.dimensionResults.map((dr) =>
        reviewById.has(dr.id) ? /** @type {any} */ (reviewById.get(dr.id)) : dr
      );
    } else {
      verdict.dimensionResults = reviewRes.results;
    }

    if (reviewRes.blockingFailed) {
      const rejectSummary = renderPromptTemplate(tpl['eval.reviewRejected'], {
        failedDims: reviewRes.failedDimNames.join(', '),
        summary: reviewRes.overallSummary,
      });
      verdict = {
        ...verdict,
        verdictClass: 'REVIEW_REJECTED',
        errorFingerprint: computeErrorFingerprint('REVIEW_REJECTED', rejectSummary),
        summary: rejectSummary,
      };
    }
  }

  const invokeData = /** @type {any} */ (invokeEnvelope?.data ?? {});
  const rawStderr = typeof invokeData.stderrSummary === 'string' ? invokeData.stderrSummary.trim() : '';
  const driverWarning = rawStderr.length > 0 ? truncateMetaText(rawStderr, 600) : null;
  const treeUnchanged =
    preTreeSha !== null && postTreeSha !== null && preTreeSha === postTreeSha;

  return {
    snapshotError: null,
    aborted: invokeEnvelope.code === RESPONSE_CODES.CLI_ABORTED,
    callId,
    workerAgent,
    preTreeSha,
    postTreeSha,
    treeUnchanged,
    driverWarning,
    invokeEnvelope,
    verdict,
    reviewTokens,
    durationMs: Date.now() - startMs,
  };
}
