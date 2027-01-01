import { execFileSync } from 'node:child_process';
import { RESPONSE_CODES } from '../contracts/schemas.js';
import { getDefaultPromptTemplates, renderPromptTemplate } from '../prompts/catalog.js';
import { generateId, runOnce } from '../runner/run-once.js';
import {
  DEFAULT_REVIEWER_AGENT_ID,
  DEFAULT_REVIEWER_AGENT_NAME,
  extractJsonObjectFromText,
} from './lead-agent.js';

const MAX_DIFF_BYTES = 12 * 1024;
const VALID_JUDGE_STATUSES = new Set(['pass', 'warn', 'fail']);

export const REVIEWER_VERDICT_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  required: ['evaluations', 'overallSummary'],
  properties: {
    evaluations: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'status', 'evidence', 'rationale'],
        properties: {
          id: { type: 'string' },
          status: { type: 'string', enum: ['pass', 'warn', 'fail'] },
          evidence: { type: 'string' },
          rationale: { type: 'string' },
        },
      },
    },
    overallSummary: { type: 'string' },
  },
});

/**
 * Capture a bounded read-only git diff summary between preTreeSha and postTreeSha
 * (falling back to working tree diff if snapshots are disabled).
 * @param {string} cwd
 * @param {string | null} preTreeSha
 * @param {string | null} postTreeSha
 * @returns {string}
 */
export function captureTreeDiffSummary(cwd, preTreeSha, postTreeSha) {
  try {
    let raw = '';
    if (preTreeSha && postTreeSha) {
      if (preTreeSha === postTreeSha) {
        return '(本步未产生文件变更)';
      }
      raw = execFileSync('git', ['diff', '--stat', '-p', preTreeSha, postTreeSha], {
        cwd,
        encoding: 'utf8',
        maxBuffer: 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } else {
      raw = execFileSync('git', ['diff', '--stat', '-p'], {
        cwd,
        encoding: 'utf8',
        maxBuffer: 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    }
    const trimmed = raw.trim();
    if (!trimmed) return '(无文本差异)';
    if (Buffer.byteLength(trimmed, 'utf8') <= MAX_DIFF_BYTES) return trimmed;
    return `${trimmed.slice(0, MAX_DIFF_BYTES)}\n... [diff truncated]`;
  } catch {
    return '(无法读取 git diff 摘要)';
  }
}

/**
 * Execute an isolated independent Reviewer (Skeptic) Agent call for all `llm_judge` dimensions
 * in one single structured invocation, ONLY after all host hard gates have passed.
 *
 * Non-compensation invariant:
 * - This function is never invoked when any blocking hard probe or tamper check fails.
 * - `blocking: true` soft dimensions failing mark `blockingFailed: true` (orchestrator -> REVIEW_REJECTED).
 * - `blocking: false` soft dimensions failing/warning surface warnings without blocking keep.
 *
 * @param {{
 *   config: import('../contracts/schemas.js').SwarmConfig,
 *   runId: string,
 *   stepIndex: number,
 *   workerCallId: string,
 *   workerAgent: import('../contracts/schemas.js').AgentIdentity,
 *   leadAgentId: string | null,
 *   goal: string,
 *   cwd: string,
 *   preTreeSha: string | null,
 *   postTreeSha: string | null,
 *   hardSummary: string,
 *   judgeDimensions: import('../contracts/schemas.js').EvalDimensionConfig[],
 *   reviewerConfig?: import('../contracts/schemas.js').ReviewerConfig | null,
 *   defaultProfileName: string,
 *   defaultModel: string | null,
 *   promptTemplates?: Record<string, string> | null,
 *   signal?: AbortSignal | null,
 *   registry: any,
 *   eventLog: ReturnType<import('../log/event-log.js').createEventLog>,
 * }} opts
 * @returns {Promise<{
 *   callId: string,
 *   reviewerAgent: import('../contracts/schemas.js').AgentIdentity,
 *   results: import('../contracts/schemas.js').EvalDimensionResult[],
 *   blockingFailed: boolean,
 *   failedDimNames: string[],
 *   overallSummary: string,
 *   durationMs: number,
 *   totalTokens: number | null,
 * }>}
 */
export async function runIndependentReview(opts) {
  const startMs = Date.now();
  const tpl = opts.promptTemplates ?? getDefaultPromptTemplates();
  const firstCustom = opts.judgeDimensions.find((d) => d.agent) ?? null;
  const reviewerAgent = {
    agentId: firstCustom?.agent?.agentId ?? opts.reviewerConfig?.agentId ?? DEFAULT_REVIEWER_AGENT_ID,
    agentRole: /** @type {'reviewer'} */ ('reviewer'),
    agentName: firstCustom?.agent?.agentName ?? opts.reviewerConfig?.agentName ?? DEFAULT_REVIEWER_AGENT_NAME,
    specialty: firstCustom?.agent?.specialty ?? 'skeptic-reviewer',
    assignedBy: opts.leadAgentId ?? 'engine',
  };

  const firstProfileDim = opts.judgeDimensions.find((d) => d.profileName) ?? null;
  const firstModelDim = opts.judgeDimensions.find((d) => d.model) ?? null;
  const profileName =
    firstProfileDim?.profileName ?? opts.reviewerConfig?.profileName ?? opts.defaultProfileName;
  const hasExplicitProfile = Boolean(firstProfileDim?.profileName ?? opts.reviewerConfig?.profileName);
  const model =
    firstModelDim?.model ?? opts.reviewerConfig?.model ?? (hasExplicitProfile ? null : opts.defaultModel);

  const callId = generateId('call');
  const diffText = captureTreeDiffSummary(opts.cwd, opts.preTreeSha, opts.postTreeSha);
  const rubricList = opts.judgeDimensions
    .map((d, i) => {
      const modeLabel = d.blocking ? '阻断项(blocking)' : '警示项(advisory)';
      return `${i + 1}. \`${d.id}\` · **${d.name}** [${modeLabel}]\n   - 审查标准：${d.rubric}${d.description ? `\n   - 说明：${d.description}` : ''}`;
    })
    .join('\n');

  const prompt = renderPromptTemplate(tpl['reviewer.prompt'], {
    stepIndex: opts.stepIndex,
    workerLabel: `${opts.workerAgent.agentName} (${opts.workerAgent.agentId})`,
    goal: opts.goal,
    hardSummary: opts.hardSummary,
    rubricList,
    diffText,
  });

  // Strictly isolated invocation: sessionId=null, dedicated callId, parentCallId=workerCallId.
  const invokeEnvelope = await runOnce({
    config: opts.config,
    runId: opts.runId,
    callId,
    parentCallId: opts.workerCallId,
    attempt: opts.stepIndex,
    profileName,
    model,
    sessionId: null,
    cwd: opts.cwd,
    timeoutMs: opts.reviewerConfig?.timeoutMs ?? null,
    input: {
      prompt,
      systemPrompt: renderPromptTemplate(tpl['reviewer.system']),
      contextFiles: [],
      outputSchema: /** @type {any} */ (REVIEWER_VERDICT_OUTPUT_SCHEMA),
    },
    promptTemplates: tpl,
    metadata: {
      agentId: reviewerAgent.agentId,
      agentRole: 'reviewer',
      agentName: reviewerAgent.agentName,
      assignedBy: reviewerAgent.assignedBy,
      stepIndex: opts.stepIndex,
      phase: 'span_review',
    },
    signal: opts.signal ?? null,
    registry: opts.registry,
    eventLog: opts.eventLog,
  });

  const invokeData = /** @type {any} */ (invokeEnvelope?.data ?? {});
  const durationMs = typeof invokeData.durationMs === 'number' ? invokeData.durationMs : Date.now() - startMs;
  const totalTokens = invokeData.usage?.totalTokens ?? null;

  /** @type {Map<string, { status: 'pass' | 'warn' | 'fail', evidence: string, rationale: string }>} */
  const parsedById = new Map();
  let overallSummary = '';
  let parseFailureReason = null;

  if (invokeEnvelope.code !== RESPONSE_CODES.OK) {
    parseFailureReason = `独立评审调用异常 [${invokeEnvelope.code}]：${invokeEnvelope.message}`;
  } else {
    const parsed = extractJsonObjectFromText(invokeData.structuredOutput, invokeData.outputText);
    if (!parsed || !Array.isArray(parsed.evaluations)) {
      parseFailureReason = '独立评审未返回符合约定结构的 evaluations JSON';
    } else {
      overallSummary =
        typeof parsed.overallSummary === 'string' && parsed.overallSummary.trim()
          ? parsed.overallSummary.trim()
          : '';
      for (const item of parsed.evaluations) {
        if (!item || typeof item !== 'object') continue;
        const id = typeof item.id === 'string' ? item.id.trim() : '';
        const st = typeof item.status === 'string' ? item.status.trim().toLowerCase() : '';
        if (!id || !VALID_JUDGE_STATUSES.has(st)) continue;
        parsedById.set(id, {
          status: /** @type {'pass' | 'warn' | 'fail'} */ (st),
          evidence: typeof item.evidence === 'string' ? item.evidence.trim() : '',
          rationale: typeof item.rationale === 'string' ? item.rationale.trim() : '',
        });
      }
    }
  }

  /** @type {import('../contracts/schemas.js').EvalDimensionResult[]} */
  const results = [];
  /** @type {string[]} */
  const failedDimNames = [];
  let blockingFailed = false;

  for (const dim of opts.judgeDimensions) {
    const blocking = dim.blocking === true;
    const matched = parsedById.get(dim.id);
    if (!matched) {
      const reason = parseFailureReason ?? `评审结果遗漏维度 "${dim.id}"`;
      const fallbackStatus = blocking ? 'fail' : 'warn';
      if (blocking) {
        blockingFailed = true;
        failedDimNames.push(dim.name);
      }
      results.push({
        id: dim.id,
        name: dim.name,
        kind: 'llm_judge',
        blocking,
        status: fallbackStatus,
        exitCode: null,
        durationMs,
        metricName: null,
        metricValue: null,
        metricDelta: null,
        summary: reason,
        evidence: null,
        rationale: reason,
        reviewerAgentId: reviewerAgent.agentId,
      });
      continue;
    }

    const effectiveStatus = matched.status;
    if (effectiveStatus === 'fail' && blocking) {
      blockingFailed = true;
      failedDimNames.push(dim.name);
    }
    const summaryText = matched.rationale || matched.evidence || `评审结论：${effectiveStatus}`;
    results.push({
      id: dim.id,
      name: dim.name,
      kind: 'llm_judge',
      blocking,
      status: effectiveStatus,
      exitCode: null,
      durationMs,
      metricName: null,
      metricValue: null,
      metricDelta: null,
      summary: summaryText,
      evidence: matched.evidence || null,
      rationale: matched.rationale || null,
      reviewerAgentId: reviewerAgent.agentId,
    });
  }

  if (!overallSummary) {
    overallSummary =
      parseFailureReason ??
      results.map((r) => `[${r.name}] ${r.status}: ${r.summary ?? ''}`).join('；');
  }

  opts.eventLog.append('span_review', callId, {
    stepIndex: opts.stepIndex,
    workerCallId: opts.workerCallId,
    reviewerAgent,
    profileName: invokeData.profileName ?? profileName,
    model: invokeData.model ?? model,
    blockingFailed,
    failedDimNames,
    overallSummary,
    results,
    durationMs,
    totalTokens,
  });

  return {
    callId,
    reviewerAgent,
    results,
    blockingFailed,
    failedDimNames,
    overallSummary,
    durationMs,
    totalTokens,
  };
}
