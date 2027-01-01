import fs from 'node:fs';
import path from 'node:path';
import { RESPONSE_CODES, createEnvelope } from '../contracts/schemas.js';
import {
  isPlainObject,
  validateAtomicFlowSpec,
  validateEvalConfig,
} from '../contracts/validate.js';
import { getDefaultPromptTemplates, renderPromptTemplate } from '../prompts/catalog.js';
import { generateId, runOnce } from '../runner/run-once.js';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', 'coverage', '.ddo']);
const MANIFEST_FILES = ['package.json', 'pyproject.toml', 'go.mod', 'Cargo.toml', 'Makefile'];
const MAX_TREE_ENTRIES = 80;
const MAX_MANIFEST_BYTES = 4096;

export const DEFAULT_LEAD_AGENT_ID = 'lead-commander';
export const DEFAULT_LEAD_AGENT_NAME = '主 Agent 指挥官';
export const DEFAULT_REVIEWER_AGENT_ID = 'reviewer-skeptic';
export const DEFAULT_REVIEWER_AGENT_NAME = '独立 Skeptic 复核员';
export const DEFAULT_VERIFIER_AGENT_ID = 'host-verifier';
export const DEFAULT_VERIFIER_AGENT_NAME = '宿主机硬裁判';

export const LEAD_PLAN_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  required: ['title', 'planSummary', 'flows', 'eval'],
  properties: {
    title: { type: 'string' },
    planSummary: { type: 'string' },
    roster: {
      type: 'array',
      items: {
        type: 'object',
        required: ['agentId', 'agentRole', 'agentName'],
        properties: {
          agentId: { type: 'string' },
          agentRole: { type: 'string', enum: ['lead', 'worker', 'reviewer', 'verifier'] },
          agentName: { type: 'string' },
          specialty: { type: 'string' },
          assignedBy: { type: 'string' },
        },
      },
    },
    flows: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['id', 'prompt'],
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          prompt: { type: 'string' },
          rules: { type: 'array', items: { type: 'string' } },
          agent: {
            type: 'object',
            required: ['agentId', 'agentRole', 'agentName'],
            properties: {
              agentId: { type: 'string' },
              agentRole: { type: 'string', enum: ['worker'] },
              agentName: { type: 'string' },
              specialty: { type: 'string' },
              assignedBy: { type: 'string' },
            },
          },
        },
      },
    },
    eval: {
      type: 'object',
      required: ['dimensions'],
      properties: {
        protectedPaths: { type: 'array', items: { type: 'string' } },
        dimensions: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            required: ['id', 'name', 'kind'],
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              kind: { type: 'string', enum: ['hard_check', 'hard_metric', 'llm_judge'] },
              description: { type: 'string' },
              blocking: { type: 'boolean' },
              command: { type: 'string' },
              args: { type: 'array', items: { type: 'string' } },
              rubric: { type: 'string' },
              metric: {
                type: 'object',
                required: ['name', 'kind', 'direction'],
                properties: {
                  name: { type: 'string' },
                  kind: { type: 'string', enum: ['json_field', 'regex'] },
                  key: { type: 'string' },
                  pattern: { type: 'string' },
                  direction: { type: 'string', enum: ['higher_is_better', 'lower_is_better'] },
                  target: { type: ['number', 'null'] },
                  primary: { type: 'boolean' },
                },
              },
            },
          },
        },
      },
    },
  },
});

export const LEAD_REPLAN_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  required: ['diagnosis', 'guidance'],
  properties: {
    diagnosis: { type: 'string' },
    guidance: { type: 'string' },
    nextProfileName: { type: ['string', 'null'] },
    nextAgent: {
      type: ['object', 'null'],
      properties: {
        agentId: { type: 'string' },
        agentName: { type: 'string' },
        specialty: { type: 'string' },
      },
    },
  },
});

/**
 * Safely extract a JSON object from either structured output or text containing markdown fenced JSON.
 * Uses deterministic parsing with zero backtracking regex risk.
 * @param {unknown} structuredOutput
 * @param {string | null | undefined} outputText
 * @returns {Record<string, any> | null}
 */
export function extractJsonObjectFromText(structuredOutput, outputText) {
  if (isPlainObject(structuredOutput)) {
    return /** @type {Record<string, any>} */ (structuredOutput);
  }
  if (typeof outputText !== 'string' || !outputText.trim()) return null;
  const trimmed = outputText.trim();

  // 1. Direct JSON parse.
  try {
    const parsed = JSON.parse(trimmed);
    if (isPlainObject(parsed)) return /** @type {Record<string, any>} */ (parsed);
  } catch {
    // Continue to fenced/balanced scan.
  }

  // 2. Scan fenced code blocks (preferring the last valid JSON object block).
  const fenceToken = '```';
  let pos = 0;
  /** @type {Record<string, any> | null} */
  let lastValidBlock = null;
  while (pos < trimmed.length) {
    const start = trimmed.indexOf(fenceToken, pos);
    if (start < 0) break;
    const nl = trimmed.indexOf('\n', start + fenceToken.length);
    if (nl < 0) break;
    const end = trimmed.indexOf(fenceToken, nl + 1);
    if (end < 0) break;
    const body = trimmed.slice(nl + 1, end).trim();
    if (body.startsWith('{')) {
      try {
        const parsed = JSON.parse(body);
        if (isPlainObject(parsed)) {
          lastValidBlock = /** @type {Record<string, any>} */ (parsed);
        }
      } catch {
        // Ignore non-JSON fenced block.
      }
    }
    pos = end + fenceToken.length;
  }
  if (lastValidBlock) return lastValidBlock;

  // 3. Fallback: outermost `{ ... }` slice.
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      if (isPlainObject(parsed)) return /** @type {Record<string, any>} */ (parsed);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Collect a fast (<20ms), read-only repository profile (depth <= 2 tree + key manifests)
 * for Lead Agent dynamic planning without spawning external subprocesses.
 * @param {string} cwd
 * @returns {string}
 */
export function collectReadOnlyRepoProfile(cwd) {
  const baseDir = path.resolve(cwd);
  /** @type {string[]} */
  const entries = [];

  /**
   * @param {string} dir
   * @param {string} relPrefix
   * @param {number} depth
   */
  const walk = (dir, relPrefix, depth) => {
    if (entries.length >= MAX_TREE_ENTRIES || depth > 2) return;
    /** @type {fs.Dirent[]} */
    let list = [];
    try {
      list = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const d of list) {
      if (entries.length >= MAX_TREE_ENTRIES) break;
      if (SKIP_DIRS.has(d.name)) continue;
      const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      if (d.isDirectory()) {
        entries.push(`${rel}/`);
        if (depth < 2) {
          walk(path.join(dir, d.name), rel, depth + 1);
        }
      } else {
        entries.push(rel);
      }
    }
  };

  walk(baseDir, '', 1);

  const blocks = [`### 目录结构（最多 ${MAX_TREE_ENTRIES} 项）`, entries.map((e) => `- ${e}`).join('\n') || '- （空目录）'];

  for (const manifest of MANIFEST_FILES) {
    const abs = path.join(baseDir, manifest);
    if (!fs.existsSync(abs)) continue;
    try {
      const stat = fs.statSync(abs);
      if (!stat.isFile()) continue;
      const raw = fs.readFileSync(abs, 'utf8');
      const snippet = raw.length > MAX_MANIFEST_BYTES ? `${raw.slice(0, MAX_MANIFEST_BYTES)}\n...` : raw;
      blocks.push(`### ${manifest}\n\`\`\`\n${snippet.trim()}\n\`\`\``);
    } catch {
      // Ignore unreadable manifest.
    }
  }

  return blocks.join('\n\n');
}

/**
 * Normalize a safe agent identity for a worker flow when `flow.agent` is absent or partial.
 * @param {import('../contracts/schemas.js').AtomicFlowSpec} flow
 * @param {string | null} assignedBy
 * @returns {import('../contracts/schemas.js').AgentIdentity}
 */
export function resolveWorkerIdentity(flow, assignedBy = null) {
  if (flow.agent && typeof flow.agent === 'object') {
    return {
      agentId: flow.agent.agentId,
      agentRole: flow.agent.agentRole ?? 'worker',
      agentName: flow.agent.agentName,
      specialty: flow.agent.specialty ?? null,
      assignedBy: flow.agent.assignedBy ?? assignedBy ?? 'user-spec',
    };
  }
  const safeId = `worker-${flow.id}`.replace(/[^a-zA-Z0-9._-]/g, '-');
  return {
    agentId: safeId,
    agentRole: 'worker',
    agentName: flow.name || flow.id,
    specialty: null,
    assignedBy: assignedBy ?? 'user-spec',
  };
}

/**
 * Build canonical deduplicated 4-role roster for a run.
 * @param {{
 *   leadAgent: import('../contracts/schemas.js').AgentIdentity | null,
 *   flows: import('../contracts/schemas.js').AtomicFlowSpec[],
 *   evalConfig: import('../contracts/schemas.js').EvalConfig,
 *   reviewerConfig?: import('../contracts/schemas.js').ReviewerConfig | null,
 *   declaredRoster?: import('../contracts/schemas.js').AgentIdentity[] | null,
 * }} opts
 * @returns {import('../contracts/schemas.js').AgentIdentity[]}
 */
export function buildRunRoster(opts) {
  /** @type {Map<string, import('../contracts/schemas.js').AgentIdentity>} */
  const byId = new Map();
  const add = (ag) => {
    if (!ag || !ag.agentId) return;
    if (!byId.has(ag.agentId)) {
      byId.set(ag.agentId, {
        agentId: ag.agentId,
        agentRole: ag.agentRole,
        agentName: ag.agentName,
        specialty: ag.specialty ?? null,
        assignedBy: ag.assignedBy ?? null,
      });
    }
  };

  if (opts.leadAgent) add(opts.leadAgent);
  for (const ag of opts.declaredRoster ?? []) add(ag);
  for (const fl of opts.flows) {
    add(resolveWorkerIdentity(fl, opts.leadAgent?.agentId ?? 'user-spec'));
  }

  const judgeDims = (opts.evalConfig.dimensions ?? []).filter((d) => d.kind === 'llm_judge');
  if (judgeDims.length > 0) {
    let addedCustomReviewer = false;
    for (const d of judgeDims) {
      if (d.agent) {
        add({
          ...d.agent,
          agentRole: 'reviewer',
          assignedBy: d.agent.assignedBy ?? opts.leadAgent?.agentId ?? 'user-spec',
        });
        addedCustomReviewer = true;
      }
    }
    if (!addedCustomReviewer) {
      add({
        agentId: opts.reviewerConfig?.agentId ?? DEFAULT_REVIEWER_AGENT_ID,
        agentRole: 'reviewer',
        agentName: opts.reviewerConfig?.agentName ?? DEFAULT_REVIEWER_AGENT_NAME,
        specialty: 'skeptic-reviewer',
        assignedBy: opts.leadAgent?.agentId ?? 'user-spec',
      });
    }
  }

  add({
    agentId: DEFAULT_VERIFIER_AGENT_ID,
    agentRole: 'verifier',
    agentName: DEFAULT_VERIFIER_AGENT_NAME,
    specialty: 'deterministic-host-gate',
    assignedBy: opts.leadAgent?.agentId ?? 'engine',
  });

  return [...byId.values()];
}

/**
 * Execute Lead Agent pre-run dynamic planning:
 * inspects read-only repo profile + goal -> invokes Lead Agent with JSON Schema ->
 * validates synthesized EvalConfig (dimensions[]) and named Worker Flows[].
 *
 * @param {{
 *   config: import('../contracts/schemas.js').SwarmConfig,
 *   runId: string,
 *   goal: string,
 *   cwd: string,
 *   leadConfig?: import('../contracts/schemas.js').LeadConfig | null,
 *   reviewerConfig?: import('../contracts/schemas.js').ReviewerConfig | null,
 *   existingFlows?: import('../contracts/schemas.js').AtomicFlowSpec[] | null,
 *   existingEval?: import('../contracts/schemas.js').EvalConfig | null,
 *   defaultProfileName: string,
 *   defaultModel: string | null,
 *   promptTemplates?: Record<string, string> | null,
 *   signal?: AbortSignal | null,
 *   registry: any,
 *   eventLog: ReturnType<import('../log/event-log.js').createEventLog>,
 * }} opts
 */
export async function runLeadPlan(opts) {
  const tpl = opts.promptTemplates ?? getDefaultPromptTemplates();
  const leadAgent = {
    agentId: opts.leadConfig?.agentId ?? DEFAULT_LEAD_AGENT_ID,
    agentRole: /** @type {'lead'} */ ('lead'),
    agentName: opts.leadConfig?.agentName ?? DEFAULT_LEAD_AGENT_NAME,
    specialty: 'planner-commander',
    assignedBy: 'user',
  };

  const profileName = opts.leadConfig?.profileName ?? opts.defaultProfileName;
  const model = opts.leadConfig?.model ?? (opts.leadConfig?.profileName ? null : opts.defaultModel);
  const callId = generateId('call');
  const repoProfile = collectReadOnlyRepoProfile(opts.cwd);

  const systemPrompt = renderPromptTemplate(tpl['lead.planSystem']);
  const prompt = renderPromptTemplate(tpl['lead.planPrompt'], {
    goal: opts.goal,
    cwd: opts.cwd,
    repoProfile,
  });

  const invokeEnvelope = await runOnce({
    config: opts.config,
    runId: opts.runId,
    callId,
    attempt: 1,
    profileName,
    model,
    sessionId: null,
    cwd: opts.cwd,
    timeoutMs: opts.leadConfig?.timeoutMs ?? null,
    input: {
      prompt,
      systemPrompt,
      contextFiles: [],
      outputSchema: /** @type {any} */ (LEAD_PLAN_OUTPUT_SCHEMA),
    },
    promptTemplates: tpl,
    metadata: {
      agentId: leadAgent.agentId,
      agentRole: 'lead',
      agentName: leadAgent.agentName,
      assignedBy: 'user',
      phase: 'lead_plan',
      flowGoal: opts.goal.slice(0, 1024),
    },
    signal: opts.signal ?? null,
    registry: opts.registry,
    eventLog: opts.eventLog,
  });

  if (invokeEnvelope.code !== RESPONSE_CODES.OK || !invokeEnvelope.data) {
    return { ok: false, envelope: invokeEnvelope };
  }

  const invokeData = /** @type {any} */ (invokeEnvelope.data);
  const parsed = extractJsonObjectFromText(invokeData.structuredOutput, invokeData.outputText);
  if (!parsed) {
    return {
      ok: false,
      envelope: createEnvelope(
        RESPONSE_CODES.LEAD_PLAN_INVALID,
        'Lead Agent planning output is not a valid JSON object',
        { runId: opts.runId, callId, outputPreview: String(invokeData.outputText ?? '').slice(0, 400) }
      ),
    };
  }

  const rawFlows = opts.existingFlows ?? (Array.isArray(parsed.flows) ? parsed.flows : null);
  const rawEval = opts.existingEval ?? (isPlainObject(parsed.eval) ? parsed.eval : null);

  if (!Array.isArray(rawFlows) || rawFlows.length === 0) {
    return {
      ok: false,
      envelope: createEnvelope(
        RESPONSE_CODES.LEAD_PLAN_INVALID,
        'Lead Agent plan must contain a non-empty flows array',
        { runId: opts.runId, callId }
      ),
    };
  }
  if (!isPlainObject(rawEval)) {
    return {
      ok: false,
      envelope: createEnvelope(
        RESPONSE_CODES.LEAD_PLAN_INVALID,
        'Lead Agent plan must contain a valid eval object',
        { runId: opts.runId, callId }
      ),
    };
  }

  // Normalize worker identities so every planned flow carries explicit agent metadata assigned by leadAgent.
  const normalizedFlows = rawFlows.map((fl) => {
    if (!isPlainObject(fl)) return fl;
    const ag = isPlainObject(fl.agent)
      ? {
          agentId: fl.agent.agentId,
          agentRole: fl.agent.agentRole ?? 'worker',
          agentName: fl.agent.agentName,
          specialty: fl.agent.specialty ?? null,
          assignedBy: fl.agent.assignedBy ?? leadAgent.agentId,
        }
      : resolveWorkerIdentity(/** @type {any} */ (fl), leadAgent.agentId);
    return {
      ...fl,
      agent: ag,
    };
  });

  /** @type {string[]} */
  const errors = [];
  for (let i = 0; i < normalizedFlows.length; i += 1) {
    const res = validateAtomicFlowSpec(normalizedFlows[i], `plan.flows[${i}]`);
    errors.push(...res.errors);
  }
  const evalCheck = validateEvalConfig(rawEval, 'plan.eval');
  errors.push(...evalCheck.errors);

  if (errors.length > 0) {
    return {
      ok: false,
      envelope: createEnvelope(
        RESPONSE_CODES.LEAD_PLAN_INVALID,
        'Lead Agent plan failed safety/contract validation',
        { runId: opts.runId, callId, errors }
      ),
    };
  }

  const title =
    typeof parsed.title === 'string' && parsed.title.trim()
      ? parsed.title.trim()
      : opts.goal.slice(0, 80);
  const planSummary =
    typeof parsed.planSummary === 'string' && parsed.planSummary.trim()
      ? parsed.planSummary.trim()
      : `主 Agent ${leadAgent.agentName} 已动态生成 ${rawEval.dimensions?.length ?? 1} 项评估维度与 ${normalizedFlows.length} 个执行阶段`;

  const roster = buildRunRoster({
    leadAgent,
    flows: /** @type {any} */ (normalizedFlows),
    evalConfig: /** @type {any} */ (rawEval),
    reviewerConfig: opts.reviewerConfig ?? null,
    declaredRoster: Array.isArray(parsed.roster) ? parsed.roster : null,
  });

  opts.eventLog.append('lead_plan', callId, {
    runId: opts.runId,
    leadAgent,
    profileName: invokeData.profileName ?? profileName,
    model: invokeData.model ?? model,
    title,
    planSummary,
    roster,
    flowIds: normalizedFlows.map((f) => f.id),
    evalDimensions: Array.isArray(rawEval.dimensions) ? rawEval.dimensions : null,
    durationMs: invokeData.durationMs ?? null,
    totalTokens: invokeData.usage?.totalTokens ?? null,
  });

  return {
    ok: true,
    plan: {
      callId,
      title,
      planSummary,
      leadAgent,
      roster,
      flows: /** @type {import('../contracts/schemas.js').AtomicFlowSpec[]} */ (normalizedFlows),
      eval: /** @type {import('../contracts/schemas.js').EvalConfig} */ (rawEval),
      durationMs: invokeData.durationMs ?? 0,
      totalTokens: invokeData.usage?.totalTokens ?? null,
    },
  };
}

/**
 * Execute Lead Agent escalation replanning when the pathology watchdog triggers in-run recovery.
 * Never throws; returns `{ ok: false }` on any error so orchestrator cleanly falls back to deterministic guidance.
 *
 * @param {{
 *   config: import('../contracts/schemas.js').SwarmConfig,
 *   runId: string,
 *   goal: string,
 *   cwd: string,
 *   leadAgent: import('../contracts/schemas.js').AgentIdentity,
 *   leadConfig?: import('../contracts/schemas.js').LeadConfig | null,
 *   defaultProfileName: string,
 *   defaultModel: string | null,
 *   attempt: number,
 *   maxAttempts: number,
 *   reason: string,
 *   recentSpans: import('../contracts/schemas.js').OperatorSpan[],
 *   currentAgent: import('../contracts/schemas.js').AgentIdentity,
 *   currentProfile: string,
 *   fallbackProfiles: string[],
 *   promptTemplates?: Record<string, string> | null,
 *   signal?: AbortSignal | null,
 *   registry: any,
 *   eventLog: ReturnType<import('../log/event-log.js').createEventLog>,
 * }} opts
 */
export async function runLeadReplan(opts) {
  const tpl = opts.promptTemplates ?? getDefaultPromptTemplates();
  const profileName = opts.leadConfig?.profileName ?? opts.defaultProfileName;
  const model = opts.leadConfig?.model ?? (opts.leadConfig?.profileName ? null : opts.defaultModel);
  const callId = generateId('call');

  const historyLines = opts.recentSpans.slice(-5).map((sp) => {
    const dimBits = Array.isArray(sp.evalResults)
      ? `｜维度：${sp.evalResults.map((d) => `${d.name}=${d.status}`).join(', ')}`
      : '';
    return `- Step #${sp.stepIndex} [${sp.agentName ?? sp.flowId}] ${sp.verdictClass} -> ${sp.branchOutcome}${dimBits}｜摘要：${sp.summary ?? '—'}`;
  });

  const prompt = renderPromptTemplate(tpl['lead.replanPrompt'], {
    attempt: opts.attempt,
    maxAttempts: opts.maxAttempts,
    reason: opts.reason,
    goal: opts.goal,
    failureHistory: historyLines.join('\n') || '（暂无历史）',
    currentAgent: `${opts.currentAgent.agentName} (${opts.currentAgent.agentId})`,
    currentProfile: opts.currentProfile,
    fallbackProfiles: opts.fallbackProfiles.length > 0 ? opts.fallbackProfiles.join(', ') : '（无）',
  });

  try {
    const invokeEnvelope = await runOnce({
      config: opts.config,
      runId: opts.runId,
      callId,
      attempt: opts.attempt,
      profileName,
      model,
      sessionId: null,
      cwd: opts.cwd,
      timeoutMs: opts.leadConfig?.timeoutMs ?? null,
      input: {
        prompt,
        systemPrompt: renderPromptTemplate(tpl['lead.replanSystem']),
        contextFiles: [],
        outputSchema: /** @type {any} */ (LEAD_REPLAN_OUTPUT_SCHEMA),
      },
      promptTemplates: tpl,
      metadata: {
        agentId: opts.leadAgent.agentId,
        agentRole: 'lead',
        agentName: opts.leadAgent.agentName,
        assignedBy: 'watchdog',
        phase: 'lead_replan',
        recoveryReason: opts.reason,
      },
      signal: opts.signal ?? null,
      registry: opts.registry,
      eventLog: opts.eventLog,
    });

    if (invokeEnvelope.code !== RESPONSE_CODES.OK || !invokeEnvelope.data) {
      return { ok: false, callId, error: invokeEnvelope.message };
    }
    const data = /** @type {any} */ (invokeEnvelope.data);
    const parsed = extractJsonObjectFromText(data.structuredOutput, data.outputText);
    if (!parsed || typeof parsed.guidance !== 'string' || !parsed.guidance.trim()) {
      return { ok: false, callId, error: 'replan output missing valid guidance' };
    }

    const diagnosis =
      typeof parsed.diagnosis === 'string' && parsed.diagnosis.trim()
        ? parsed.diagnosis.trim()
        : `主 Agent 复盘熔断原因：${opts.reason}`;
    const guidance = parsed.guidance.trim();
    const requestedProfile =
      typeof parsed.nextProfileName === 'string' &&
      parsed.nextProfileName.trim() &&
      opts.config.profiles?.[parsed.nextProfileName.trim()]?.enabled !== false
        ? parsed.nextProfileName.trim()
        : null;

    let nextAgent = null;
    if (
      isPlainObject(parsed.nextAgent) &&
      typeof parsed.nextAgent.agentId === 'string' &&
      /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(parsed.nextAgent.agentId) &&
      typeof parsed.nextAgent.agentName === 'string' &&
      parsed.nextAgent.agentName.trim()
    ) {
      nextAgent = {
        agentId: parsed.nextAgent.agentId.trim(),
        agentRole: /** @type {'worker'} */ ('worker'),
        agentName: parsed.nextAgent.agentName.trim(),
        specialty:
          typeof parsed.nextAgent.specialty === 'string' && parsed.nextAgent.specialty.trim()
            ? parsed.nextAgent.specialty.trim()
            : null,
        assignedBy: opts.leadAgent.agentId,
      };
    }

    return {
      ok: true,
      callId,
      diagnosis,
      guidance,
      nextProfileName: requestedProfile,
      nextAgent,
    };
  } catch (err) {
    return {
      ok: false,
      callId,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
