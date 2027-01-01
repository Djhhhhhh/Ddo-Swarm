import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const OBSERVER_CODES = Object.freeze({
  OK: 20000,
  INVALID_REQUEST: 40003,
  NOT_FOUND: 40401,
  INTERNAL_ERROR: 50000,
  LEDGER_ERROR: 50002,
});

export const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
export const VALID_RUN_STATUS_FILTERS = new Set([
  'all',
  'running',
  'completed',
  'stopped',
  'tampered',
  'failed',
]);
export const VALID_EVENT_TYPES = new Set([
  'all',
  'lead_plan',
  'lead_replan',
  'flow_start',
  'flow_resume',
  'watchdog_recovery',
  'call_start',
  'driver_event',
  'call_end',
  'span_snapshot',
  'span_eval',
  'span_review',
  'span_decision',
  'flow_end',
]);

const MAX_EVENTS_BYTES = 256 * 1024;
const MAX_STRING_CHARS = 2048;
const MAX_READABLE_TEXT_CHARS = 16384;
const MAX_ARRAY_ITEMS = 24;
const MAX_OBJECT_DEPTH = 5;

/**
 * Resolve Ddo-Swarm home directory (~/.ddo-swarm or DDO_SWARM_HOME).
 * @param {string | null} [overrideHome]
 * @returns {string}
 */
export function resolveSwarmHome(overrideHome = null) {
  const raw = overrideHome ?? process.env.DDO_SWARM_HOME;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return path.resolve(raw.trim());
  }
  return path.join(os.homedir(), '.ddo-swarm');
}

/**
 * @param {string | null} [overrideHome]
 */
export function resolveSwarmPaths(overrideHome = null) {
  const swarmHome = resolveSwarmHome(overrideHome);
  return {
    swarmHome,
    configPath: path.join(swarmHome, 'config.json'),
    ledgerPath: path.join(swarmHome, 'ledger.db'),
    defaultLogDir: path.join(swarmHome, 'runs'),
  };
}

/**
 * Safely truncate nested JSON payloads so tool responses stay bounded.
 * @param {unknown} value
 * @param {number} [depth]
 * @returns {unknown}
 */
export function sanitizePayload(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (value.length <= MAX_STRING_CHARS) return value;
    return `${value.slice(0, MAX_STRING_CHARS)}… [truncated ${value.length - MAX_STRING_CHARS} chars]`;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= MAX_OBJECT_DEPTH) return '[max-depth]';
  if (Array.isArray(value)) {
    const sliced = value.slice(0, MAX_ARRAY_ITEMS).map((item) => sanitizePayload(item, depth + 1));
    if (value.length > MAX_ARRAY_ITEMS) {
      sliced.push(`[+${value.length - MAX_ARRAY_ITEMS} more items]`);
    }
    return sliced;
  }
  if (typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const out = {};
    const entries = Object.entries(/** @type {Record<string, unknown>} */ (value));
    for (const [k, v] of entries.slice(0, 40)) {
      out[k] = sanitizePayload(v, depth + 1);
    }
    if (entries.length > 40) {
      out._truncatedKeys = entries.length - 40;
    }
    return out;
  }
  return String(value);
}

/**
 * Safely parse a nullable JSON text column without throwing on legacy/corrupt data.
 * @param {unknown} raw
 * @returns {any}
 */
function safeJsonParse(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Map an event name + optional payload/callRole to its true architectural actor role:
 * `lead` (主 Agent / 编排), `worker` (执行子 Agent), `reviewer` (独立评审), `verifier` (宿主机硬裁判).
 * @param {string} eventName
 * @param {Record<string, any> | null} [payload]
 * @param {string | null} [callRoleHint]
 * @returns {'lead' | 'worker' | 'reviewer' | 'verifier'}
 */
export function classifyEventActor(eventName, payload = null, callRoleHint = null) {
  if (
    eventName === 'lead_plan' ||
    eventName === 'lead_replan' ||
    eventName === 'flow_start' ||
    eventName === 'flow_resume' ||
    eventName === 'watchdog_recovery' ||
    eventName === 'span_decision' ||
    eventName === 'flow_end'
  ) {
    return 'lead';
  }
  if (eventName === 'span_review') {
    return 'reviewer';
  }
  if (eventName === 'span_snapshot' || eventName === 'span_eval') {
    return 'verifier';
  }
  const metaRole =
    payload?.metadata?.agentRole ??
    payload?.data?.metadata?.agentRole ??
    callRoleHint ??
    null;
  if (metaRole === 'lead' || metaRole === 'reviewer' || metaRole === 'verifier' || metaRole === 'worker') {
    return metaRole;
  }
  return 'worker';
}

/**
 * Parse readable title, core goal, rules, and previous-step feedback from
 * AtomicFlow's standardized dispatch prompt (supporting default zh-CN,
 * historical English headers, and generic Markdown fallback).
 * @param {string | null} promptText
 */
function parseDispatchedPrompt(promptText) {
  if (typeof promptText !== 'string' || !promptText.trim()) {
    return { title: null, goal: null, feedback: null, raw: null };
  }
  const text = promptText.trim();
  let title = null;
  let rest = text;

  const zhHeadMatch = text.match(
    /^#\s*原子流派发[：:]\s*(.+?)(?:\s*(?:（|\()第\s*\d+\s*步(?:）|\)))?\s*(?:\r?\n|$)/
  );
  const enHeadMatch = !zhHeadMatch
    ? text.match(/^#\s*AtomicFlow Dispatch:\s*(.+?)(?:\s*\(Step\s+\d+\))?\s*(?:\r?\n|$)/i)
    : null;
  const genericHeadMatch =
    !zhHeadMatch && !enHeadMatch ? text.match(/^#\s+([^\r\n]+)(?:\r?\n|$)/) : null;

  const headMatch = zhHeadMatch ?? enHeadMatch ?? genericHeadMatch;
  if (headMatch) {
    title = headMatch[1].trim();
    rest = text.slice(headMatch[0].length).trim();
  }

  // Extract core goal paragraph before first "## " section.
  const firstHeadingIdx = rest.search(/^##\s+/m);
  const goalBlock = (firstHeadingIdx >= 0 ? rest.slice(0, firstHeadingIdx) : rest).trim();
  const goal = goalBlock
    ? goalBlock.length > MAX_READABLE_TEXT_CHARS
      ? `${goalBlock.slice(0, MAX_READABLE_TEXT_CHARS)}…`
      : goalBlock
    : null;

  // Extract guardrails/rules section if present so UI can display complete task spec.
  let guardrails = null;
  const grMatch = rest.match(
    /##\s*(?:护栏与规则|Guardrails[^\n]*)[^\n]*\n([\s\S]*?)(?:\n##\s+|$)/i
  );
  if (grMatch && grMatch[1].trim()) {
    const rawGr = grMatch[1].trim();
    guardrails =
      rawGr.length > MAX_READABLE_TEXT_CHARS
        ? `${rawGr.slice(0, MAX_READABLE_TEXT_CHARS)}…`
        : rawGr;
  }

  // Extract prior objective feedback section (zh-CN or historical English).
  let feedback = null;
  const fbMatch = rest.match(
    /##\s*(?:上一步客观反馈|Previous Step Objective Feedback)[^\n]*\n([\s\S]*?)(?:\n##\s+|$)/i
  );
  if (fbMatch && fbMatch[1].trim()) {
    const rawFb = fbMatch[1].trim();
    feedback = rawFb.length > 1600 ? `${rawFb.slice(0, 1600)}…` : rawFb;
  }

  return {
    title,
    goal,
    guardrails,
    feedback,
    raw:
      text.length > MAX_READABLE_TEXT_CHARS
        ? `${text.slice(0, MAX_READABLE_TEXT_CHARS)}…`
        : text,
  };
}

/**
 * Resolve dispatch title/goal/feedback preferring structured call_start metadata
 * (immune to arbitrary user-customized templates), with regex fallback for legacy logs.
 * @param {Record<string, any> | null | undefined} callStartPayload
 */
function extractDispatchContext(callStartPayload) {
  const promptText = callStartPayload?.input?.prompt ?? callStartPayload?.prompt ?? null;
  const parsed = parseDispatchedPrompt(promptText);
  const meta =
    callStartPayload?.metadata && typeof callStartPayload.metadata === 'object'
      ? callStartPayload.metadata
      : null;

  const metaTitle =
    typeof meta?.flowTitle === 'string' && meta.flowTitle.trim() ? meta.flowTitle.trim() : null;
  const metaGoalRaw =
    typeof meta?.flowGoal === 'string' && meta.flowGoal.trim() ? meta.flowGoal.trim() : null;
  const metaGoal =
    metaGoalRaw && metaGoalRaw.length > MAX_READABLE_TEXT_CHARS
      ? `${metaGoalRaw.slice(0, MAX_READABLE_TEXT_CHARS)}…`
      : metaGoalRaw;
  const metaFbRaw =
    typeof meta?.priorFeedback === 'string' && meta.priorFeedback.trim()
      ? meta.priorFeedback.trim()
      : null;
  const metaFeedback =
    metaFbRaw && metaFbRaw.length > 1600 ? `${metaFbRaw.slice(0, 1600)}…` : metaFbRaw;

  return {
    title: metaTitle ?? parsed.title,
    goal: metaGoal ?? parsed.goal,
    guardrails: parsed.guardrails ?? null,
    feedback: metaFeedback ?? parsed.feedback,
    raw: parsed.raw,
  };
}

/**
 * Read a sanitized summary of ~/.ddo-swarm/config.json.
 * @param {string} configPath
 * @param {string} defaultLogDir
 */
export function readConfigSummary(configPath, defaultLogDir) {
  if (!fs.existsSync(configPath)) {
    return {
      exists: false,
      configPath,
      activeProfile: null,
      logDir: defaultLogDir,
      defaultTimeoutMs: null,
      profiles: [],
    };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const profilesObj = raw && typeof raw.profiles === 'object' && raw.profiles ? raw.profiles : {};
    const activeProfile = typeof raw?.activeProfile === 'string' ? raw.activeProfile : null;
    const profiles = Object.entries(profilesObj).map(([name, cfg]) => ({
      name,
      kind: typeof cfg?.kind === 'string' ? cfg.kind : 'unknown',
      command: typeof cfg?.command === 'string' ? cfg.command : null,
      model: typeof cfg?.model === 'string' ? cfg.model : null,
      timeoutMs: typeof cfg?.timeoutMs === 'number' ? cfg.timeoutMs : null,
      enabled: cfg?.enabled !== false,
      isActive: name === activeProfile,
    }));
    return {
      exists: true,
      configPath,
      activeProfile,
      logDir: typeof raw?.logDir === 'string' && raw.logDir.trim() ? raw.logDir : defaultLogDir,
      defaultTimeoutMs: typeof raw?.defaultTimeoutMs === 'number' ? raw.defaultTimeoutMs : null,
      profiles,
    };
  } catch (err) {
    return {
      exists: true,
      configPath,
      activeProfile: null,
      logDir: defaultLogDir,
      defaultTimeoutMs: null,
      profiles: [],
      parseError: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Map SQLite operator_spans row to camelCase with computed metricDelta.
 * @param {Record<string, any>} row
 * @param {number | null} metricDelta
 */
function mapSpanRow(row, metricDelta) {
  return {
    spanId: row.span_id,
    runId: row.run_id,
    parentSpanId: row.parent_span_id ?? null,
    stepIndex: row.step_index,
    flowId: row.flow_id,
    callId: row.call_id,
    profileName: row.profile_name,
    model: row.model ?? null,
    agentId: row.agent_id ?? null,
    agentRole: row.agent_role ?? null,
    agentName: row.agent_name ?? null,
    assignedBy: row.assigned_by ?? null,
    preTreeSha: row.pre_tree_sha ?? null,
    postTreeSha: row.post_tree_sha ?? null,
    branchOutcome: row.branch_outcome,
    verdictClass: row.verdict_class,
    metricValue: typeof row.metric_value === 'number' ? row.metric_value : null,
    metricDelta,
    errorFingerprint: row.error_fingerprint ?? null,
    durationMs: row.duration_ms,
    totalTokens: typeof row.total_tokens === 'number' ? row.total_tokens : null,
    summary: row.summary ?? null,
    evalResults: safeJsonParse(row.eval_results_json),
    createdAt: row.created_at,
  };
}

/**
 * Compute median of positive numbers.
 * @param {number[]} values
 * @returns {number | null}
 */
function median(values) {
  const valid = values
    .filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const mid = Math.floor(valid.length / 2);
  return valid.length % 2 === 1 ? valid[mid] : (valid[mid - 1] + valid[mid]) / 2;
}

/**
 * Deterministic (0 LLM) Root-Cause Tainting over a run's span DAG.
 * Classifies each span into an unambiguous causal role:
 * - WINNING_SPINE: on the kept ancestor path leading to the final bestTreeSha
 * - TAMPER_QUARANTINED: violated protected eval SHA-256 fingerprint lock
 * - ROOT_CAUSE_FAIL: first occurrence of a failure/regression fingerprint or isolated dead branch
 * - PROPAGATED_FAIL: repeated same errorFingerprint or downstream rollback tainted by an earlier failure
 * - WINDOW_HOLD: intermediate multi-step refactor held pending window evaluation
 *
 * @param {Array<Record<string, any>>} spans
 * @returns {Array<Record<string, any>>}
 */
export function applyRootCauseTainting(spans) {
  if (spans.length === 0) return [];

  /** @type {Map<string, Record<string, any>>} */
  const byId = new Map(spans.map((s) => [s.spanId, s]));

  // 1. Identify winning spine by walking backwards from the last kept span via parentSpanId.
  const winningIds = new Set();
  const keptSpans = spans.filter((s) => s.branchOutcome === 'keep');
  if (keptSpans.length > 0) {
    let cur = keptSpans[keptSpans.length - 1];
    const guard = new Set();
    while (cur && !guard.has(cur.spanId)) {
      guard.add(cur.spanId);
      winningIds.add(cur.spanId);
      cur = cur.parentSpanId ? byId.get(cur.parentSpanId) ?? null : null;
    }
  }

  // 2. Track first occurrence of each errorFingerprint to distinguish root cause vs propagation.
  /** @type {Map<string, string>} */
  const firstErrorByFp = new Map();
  /** @type {string | null} */
  let lastFailedSpanId = null;

  return spans.map((sp) => {
    /** @type {'WINNING_SPINE' | 'TAMPER_QUARANTINED' | 'ROOT_CAUSE_FAIL' | 'PROPAGATED_FAIL' | 'WINDOW_HOLD'} */
    let taintRole = 'ROOT_CAUSE_FAIL';
    /** @type {string | null} */
    let taintSourceSpanId = null;
    let taintReason = '';

    if (sp.branchOutcome === 'quarantined' || sp.verdictClass === 'REWARD_HACKING_SUSPECTED') {
      taintRole = 'TAMPER_QUARANTINED';
      taintSourceSpanId = sp.spanId;
      taintReason = '修改了受保护的验收资产，触发 SHA-256 指纹锁隔离并自动回退';
    } else if (sp.branchOutcome === 'window_hold') {
      taintRole = 'WINDOW_HOLD';
      taintReason = winningIds.has(sp.spanId)
        ? '窗口策略暂存的中间重构步，已由后续步骤合体验收并纳入胜出主干'
        : '窗口策略允许的中间重构态，暂存代码树等待后续步骤合体验收';
    } else if (winningIds.has(sp.spanId)) {
      taintRole = 'WINNING_SPINE';
      taintReason =
        sp.metricDelta !== null && sp.metricDelta !== undefined
          ? `推高最优指标 (${sp.metricDelta >= 0 ? '+' : ''}${sp.metricDelta})，留在胜出主干`
          : '通过全部硬门禁，确立为有效胜出检查点';
      lastFailedSpanId = null;
    } else if (sp.branchOutcome === 'keep') {
      // Kept earlier but superseded on a non-ancestor side branch (future width=K)
      taintRole = 'WINNING_SPINE';
      taintReason = '通过验收并保留检查点';
      lastFailedSpanId = null;
    } else {
      // reset or stopped failure branch
      const fp = sp.errorFingerprint;
      if (fp && firstErrorByFp.has(fp)) {
        taintRole = 'PROPAGATED_FAIL';
        taintSourceSpanId = firstErrorByFp.get(fp) ?? null;
        taintReason = `重复命中与 ${taintSourceSpanId} 相同的错误指纹 (${fp})`;
      } else if (sp.branchOutcome === 'stopped' && lastFailedSpanId) {
        taintRole = 'PROPAGATED_FAIL';
        taintSourceSpanId = lastFailedSpanId;
        taintReason = `受上游失败 (${lastFailedSpanId}) 触发看门狗熔断停机`;
      } else {
        taintRole = 'ROOT_CAUSE_FAIL';
        taintSourceSpanId = sp.spanId;
        if (fp) firstErrorByFp.set(fp, sp.spanId);
        if (sp.verdictClass === 'ENV_OR_COMPILE_BROKEN') {
          taintReason = '本步引入语法/编译或环境错误，已自动回退至上一个健康检查点';
        } else if (sp.verdictClass === 'METRIC_REGRESSED') {
          taintReason = '代码可运行但目标指标低于当前最优基线，已自动回退';
        } else if (sp.verdictClass === 'REVIEW_REJECTED') {
          taintReason = '硬门禁通过但阻断型独立评审未通过，已自动回退';
        } else {
          taintReason = '外部客观验收未通过，已自动回退';
        }
      }
      lastFailedSpanId = sp.spanId;
    }

    return {
      ...sp,
      onWinningSpine: winningIds.has(sp.spanId),
      taintRole,
      taintSourceSpanId,
      taintReason,
    };
  });
}

const ACTIVE_PHASE_LABELS = Object.freeze({
  executing: '子 Agent 执行中',
  evaluating: '宿主机裁判验收中',
  reviewing: '独立评审复核中',
  deciding: '主干裁决染色中',
});

/**
 * Deterministic (0 LLM) derivation of an in-flight step from events.jsonl when a run is
 * currently `running` and the latest dispatched call has not yet been committed to SQLite
 * `operator_spans`. Uses the exact same `spanId` convention (`${runId}-sp-${pad3(stepIndex)}`)
 * and `parentSpanId` rule as `src/flow/orchestrator.js` so the UI can seamlessly settle the
 * live node in place once persisted.
 *
 * @param {Record<string, any> | null | undefined} run
 * @param {Array<Record<string, any>>} spans
 * @param {Array<Record<string, any>>} records
 * @returns {Record<string, any> | null}
 */
export function deriveActiveStep(run, spans = [], records = []) {
  if (!run || run.status !== 'running' || !Array.isArray(records) || records.length === 0) {
    return null;
  }

  const settledCallIds = new Set();
  const settledStepIndices = new Set();
  let maxSettledStep = 0;
  for (const sp of spans) {
    if (sp.callId) settledCallIds.add(sp.callId);
    if (typeof sp.stepIndex === 'number' && Number.isFinite(sp.stepIndex)) {
      settledStepIndices.add(sp.stepIndex);
      if (sp.stepIndex > maxSettledStep) maxSettledStep = sp.stepIndex;
    }
  }

  /** @type {Record<string, any> | null} */
  let activeCallStart = null;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i];
    if (rec?.event !== 'call_start' || !rec.callId || settledCallIds.has(rec.callId)) continue;
    const role = rec.payload?.metadata?.agentRole;
    if (role === 'lead' || role === 'reviewer') continue;
    activeCallStart = rec;
    break;
  }
  if (!activeCallStart) return null;

  const csPayload =
    activeCallStart.payload && typeof activeCallStart.payload === 'object'
      ? activeCallStart.payload
      : {};
  const csMeta =
    csPayload.metadata && typeof csPayload.metadata === 'object' ? csPayload.metadata : {};
  const rawStepIndex =
    typeof csMeta.stepIndex === 'number' && Number.isInteger(csMeta.stepIndex) && csMeta.stepIndex > 0
      ? csMeta.stepIndex
      : typeof csPayload.attempt === 'number' &&
          Number.isInteger(csPayload.attempt) &&
          csPayload.attempt > 0
        ? csPayload.attempt
        : maxSettledStep + 1;

  if (settledStepIndices.has(rawStepIndex)) {
    return null;
  }

  const activeCallId = String(activeCallStart.callId);
  /** @type {'executing' | 'evaluating' | 'reviewing' | 'deciding'} */
  let phase = 'executing';
  let observedModel = csPayload.model ?? null;
  for (const rec of records) {
    if (rec?.callId === activeCallId) {
      if (rec.event === 'span_decision') {
        phase = 'deciding';
      } else if (rec.event === 'span_eval') {
        phase = 'deciding';
      } else if ((rec.event === 'call_end' || rec.event === 'span_snapshot') && phase === 'executing') {
        phase = 'evaluating';
      }
      if (rec.event === 'call_end' && rec.payload?.data?.model) {
        observedModel = rec.payload.data.model;
      }
    } else if (
      rec?.event === 'call_start' &&
      rec.payload?.parentCallId === activeCallId &&
      rec.payload?.metadata?.agentRole === 'reviewer'
    ) {
      phase = 'reviewing';
    } else if (rec?.event === 'span_review' && rec.payload?.workerCallId === activeCallId) {
      phase = 'deciding';
    }
  }

  // Match orchestrator.js currentParentSpanId rule:
  // if the latest settled span is window_hold, chain from it; otherwise chain from the latest keep span.
  let parentSpanId = null;
  const lastSpan = spans.length > 0 ? spans[spans.length - 1] : null;
  if (lastSpan && lastSpan.branchOutcome === 'window_hold') {
    parentSpanId = lastSpan.spanId;
  } else {
    for (let i = spans.length - 1; i >= 0; i -= 1) {
      if (spans[i].branchOutcome === 'keep') {
        parentSpanId = spans[i].spanId;
        break;
      }
    }
  }

  const parsedPrompt = extractDispatchContext(csPayload);
  const spanId = `${run.runId}-sp-${String(rawStepIndex).padStart(3, '0')}`;

  return {
    spanId,
    parentSpanId,
    stepIndex: rawStepIndex,
    callId: activeCallId,
    flowId: typeof csMeta.flowId === 'string' ? csMeta.flowId : (spans[0]?.flowId ?? 'flow'),
    agentId: typeof csMeta.agentId === 'string' ? csMeta.agentId : null,
    agentRole: typeof csMeta.agentRole === 'string' ? csMeta.agentRole : 'worker',
    agentName: typeof csMeta.agentName === 'string' ? csMeta.agentName : null,
    assignedBy: typeof csMeta.assignedBy === 'string' ? csMeta.assignedBy : null,
    profileName: csPayload.profileName ?? null,
    model: observedModel,
    phase,
    phaseLabel: ACTIVE_PHASE_LABELS[phase],
    taintRole: 'IN_FLIGHT',
    startedAt: activeCallStart.ts ?? null,
    isRecoveryStep: Boolean(csMeta.isRecoveryStep),
    recoveryReason: typeof csMeta.recoveryReason === 'string' ? csMeta.recoveryReason : null,
    isResumedStep: Boolean(csMeta.isResumedStep),
    dispatchTitle: parsedPrompt.title ?? null,
    dispatchGoal: parsedPrompt.goal ?? null,
    guardrails: parsedPrompt.guardrails ?? null,
    dispatchPrompt: parsedPrompt.raw ?? null,
  };
}

/**
 * Safely parse all complete JSON lines from an events.jsonl file.
 * @param {string | null} logPath
 * @returns {Array<Record<string, any>>}
 */
function parseJsonlRecords(logPath) {
  if (!logPath || !fs.existsSync(logPath)) return [];
  let text = '';
  try {
    text = fs.readFileSync(logPath, 'utf8');
  } catch {
    return [];
  }
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  /** @type {Array<Record<string, any>>} */
  const records = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        records.push(parsed);
      }
    } catch {
      // Tolerate partial trailing line during live writes.
    }
  }
  return records;
}

/**
 * Lightweight head reader for overview title/goal extraction: reads at most the first
 * 16 KiB of events.jsonl to locate the initial call_start without parsing entire logs.
 * @param {string | null} logPath
 * @param {number} [maxBytes]
 * @returns {Array<Record<string, any>>}
 */
function parseFirstCallStartFromHead(logPath, maxBytes = 16384) {
  if (!logPath || !fs.existsSync(logPath)) return [];
  let fd = null;
  let text = '';
  try {
    fd = fs.openSync(logPath, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    if (bytesRead <= 0) return [];
    text = buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
  const lines = text.split(/\r?\n/);
  /** @type {Array<Record<string, any>>} */
  const headEvents = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (
        parsed &&
        typeof parsed === 'object' &&
        (parsed.event === 'lead_plan' ||
          parsed.event === 'flow_start' ||
          (parsed.event === 'call_start' && parsed.payload?.metadata?.agentRole !== 'lead'))
      ) {
        headEvents.push(parsed);
        if (parsed.event === 'call_start') break;
      }
    } catch {
      // Ignore partial line at chunk boundary.
    }
  }
  return headEvents;
}

/**
 * Resolve a run's events.jsonl path safely.
 * @param {string} runId
 * @param {string | null} recordedLogPath
 * @param {string} fallbackLogDir
 */
function resolveEffectiveLogPath(runId, recordedLogPath, fallbackLogDir) {
  if (recordedLogPath && fs.existsSync(recordedLogPath)) return recordedLogPath;
  const candidate = path.join(fallbackLogDir, runId, 'events.jsonl');
  if (fs.existsSync(candidate)) return candidate;
  return recordedLogPath ?? candidate;
}

/**
 * Extract readable run title and core task goal from events.jsonl (or fallback to flowId/runId).
 * @param {Record<string, any>} runRow
 * @param {Array<Record<string, any>>} records
 * @param {Array<Record<string, any>>} spanRows
 */
function extractReadableRunTitle(runRow, records, spanRows) {
  const leadPlanRec = records.find((r) => r.event === 'lead_plan');
  const flowStartRec = records.find((r) => r.event === 'flow_start');
  const firstWorkerCall =
    records.find(
      (r) =>
        r.event === 'call_start' &&
        r.payload?.metadata?.agentRole !== 'lead' &&
        r.payload?.metadata?.agentRole !== 'reviewer'
    ) ?? records.find((r) => r.event === 'call_start');
  const parsed = extractDispatchContext(firstWorkerCall?.payload);

  const planTitle =
    typeof leadPlanRec?.payload?.title === 'string' && leadPlanRec.payload.title.trim()
      ? leadPlanRec.payload.title.trim()
      : typeof flowStartRec?.payload?.title === 'string' && flowStartRec.payload.title.trim()
        ? flowStartRec.payload.title.trim()
        : null;
  const runGoal =
    typeof runRow.goal === 'string' && runRow.goal.trim()
      ? runRow.goal.trim()
      : typeof flowStartRec?.payload?.goal === 'string' && flowStartRec.payload.goal.trim()
        ? flowStartRec.payload.goal.trim()
        : null;

  if (planTitle) {
    return { title: planTitle, goal: runGoal ?? parsed.goal, guardrails: parsed.guardrails };
  }
  if (parsed.title) {
    return { title: parsed.title, goal: runGoal ?? parsed.goal, guardrails: parsed.guardrails };
  }
  const flowId = spanRows[0]?.flow_id ?? null;
  return {
    title: flowId ? `${flowId} (${runRow.strategy_mode})` : runRow.run_id,
    goal: runGoal ?? parsed.goal,
    guardrails: parsed.guardrails,
  };
}

/**
 * Join per-step Lead/Orchestrator input, Worker identity/output, Host Verifier details,
 * and Independent Reviewer results from events.jsonl.
 * @param {Array<Record<string, any>>} spans
 * @param {Array<Record<string, any>>} records
 */
function enrichSpansWithEvents(spans, records) {
  /** @type {Map<string, Record<string, any>>} */
  const callStartByCallId = new Map();
  /** @type {Map<string, Record<string, any>>} */
  const callEndByCallId = new Map();
  /** @type {Map<string, Record<string, any>>} */
  const evalByCallId = new Map();
  /** @type {Map<string, Record<string, any>>} */
  const reviewByWorkerCallId = new Map();

  for (const r of records) {
    if (r.event === 'span_review' && r.payload?.workerCallId) {
      reviewByWorkerCallId.set(r.payload.workerCallId, r.payload ?? {});
    }
    if (!r.callId) continue;
    if (r.event === 'call_start') callStartByCallId.set(r.callId, r.payload ?? {});
    else if (r.event === 'call_end') callEndByCallId.set(r.callId, r.payload ?? {});
    else if (r.event === 'span_eval') evalByCallId.set(r.callId, r.payload ?? {});
  }

  return spans.map((sp) => {
    const cs = callStartByCallId.get(sp.callId) ?? null;
    const ce = callEndByCallId.get(sp.callId) ?? null;
    const ev = evalByCallId.get(sp.callId) ?? null;
    const rev = reviewByWorkerCallId.get(sp.callId) ?? null;
    const ceData = ce?.data && typeof ce.data === 'object' ? ce.data : {};
    const promptParsed = extractDispatchContext(cs);
    const rawOut = typeof ceData.outputText === 'string' ? ceData.outputText.trim() : null;
    const csMeta = cs?.metadata && typeof cs.metadata === 'object' ? cs.metadata : {};

    // Prefer persisted evalResults; fallback to event-stream span_eval + span_review merge.
    let evalResults = Array.isArray(sp.evalResults) ? sp.evalResults : null;
    if (!evalResults && Array.isArray(ev?.dimensionResults)) {
      const reviewMap = new Map(
        Array.isArray(rev?.results) ? rev.results.map((x) => [x.id, x]) : []
      );
      evalResults = ev.dimensionResults.map((d) => (reviewMap.has(d.id) ? reviewMap.get(d.id) : d));
    }

    return {
      ...sp,
      agentId: sp.agentId ?? (typeof csMeta.agentId === 'string' ? csMeta.agentId : null),
      agentRole: sp.agentRole ?? (typeof csMeta.agentRole === 'string' ? csMeta.agentRole : 'worker'),
      agentName: sp.agentName ?? (typeof csMeta.agentName === 'string' ? csMeta.agentName : null),
      assignedBy: sp.assignedBy ?? (typeof csMeta.assignedBy === 'string' ? csMeta.assignedBy : null),
      evalResults,
      reviewAgent: rev?.reviewerAgent ?? null,
      reviewSummary: typeof rev?.overallSummary === 'string' ? rev.overallSummary : null,
      reviewBlockingFailed: Boolean(rev?.blockingFailed),
      parentCallId: cs?.parentCallId ?? ceData.parentCallId ?? null,
      driverKind: ceData.driverKind ?? null,
      sessionId: ceData.sessionId ?? cs?.sessionId ?? null,
      dispatchTitle: promptParsed.title,
      dispatchGoal: promptParsed.goal,
      priorFeedbackInjected: promptParsed.feedback,
      dispatchPrompt: promptParsed.raw,
      isRecoveryStep: Boolean(csMeta.isRecoveryStep),
      recoveryReason: typeof csMeta.recoveryReason === 'string' ? csMeta.recoveryReason : null,
      isResumedStep: Boolean(csMeta.isResumedStep),
      resumeGuidance: typeof csMeta.resumeGuidance === 'string' ? csMeta.resumeGuidance : null,
      agentOutput:
        rawOut && rawOut.length > MAX_READABLE_TEXT_CHARS
          ? `${rawOut.slice(0, MAX_READABLE_TEXT_CHARS)}…`
          : rawOut,
      agentExitCode: typeof ceData.exitCode === 'number' ? ceData.exitCode : null,
      evalExitCode: typeof ev?.exitCode === 'number' ? ev.exitCode : null,
      evalDigestOk: typeof ev?.evalDigestOk === 'boolean' ? ev.evalDigestOk : sp.branchOutcome !== 'quarantined',
      tamperedPaths: Array.isArray(ev?.tamperedPaths) ? ev.tamperedPaths : [],
      treeChanged:
        sp.preTreeSha !== null && sp.postTreeSha !== null ? sp.preTreeSha !== sp.postTreeSha : null,
    };
  });
}

/**
 * Hydrate a run row and its ordered span rows (with tainting & readable title).
 * @param {Record<string, any>} runRow
 * @param {Record<string, any>[]} spanRows
 * @param {Array<Record<string, any>>} [records]
 * @param {{ enrich?: boolean }} [opts]
 */
function hydrateRunAndSpans(runRow, spanRows, records = [], opts = {}) {
  let keptCount = 0;
  let resetCount = 0;
  let holdCount = 0;
  let quarantineCount = 0;
  let stoppedCount = 0;
  let totalTokens = 0;
  let totalDurationMs = 0;
  /** @type {number | null} */
  let bestMetric = null;

  const baseSpans = spanRows.map((row) => {
    if (row.branch_outcome === 'keep') keptCount += 1;
    else if (row.branch_outcome === 'reset') resetCount += 1;
    else if (row.branch_outcome === 'window_hold') holdCount += 1;
    else if (row.branch_outcome === 'quarantined') quarantineCount += 1;
    else if (row.branch_outcome === 'stopped') stoppedCount += 1;

    if (typeof row.total_tokens === 'number' && Number.isFinite(row.total_tokens)) {
      totalTokens += row.total_tokens;
    }
    if (typeof row.duration_ms === 'number' && Number.isFinite(row.duration_ms)) {
      totalDurationMs += row.duration_ms;
    }

    let delta = null;
    if (typeof row.metric_value === 'number' && Number.isFinite(row.metric_value)) {
      if (bestMetric !== null) {
        delta = Number((row.metric_value - bestMetric).toFixed(4));
      }
      if (row.branch_outcome === 'keep') {
        bestMetric = row.metric_value;
      }
    }
    return mapSpanRow(row, delta);
  });

  const totalSteps = baseSpans.length;
  const wasteRatio =
    totalSteps === 0 ? 0 : Number(((totalSteps - keptCount) / totalSteps).toFixed(4));
  const medDur = median(baseSpans.map((s) => s.durationMs));

  const withWaste = baseSpans.map((sp) => ({
    ...sp,
    highWasteFlag:
      sp.branchOutcome === 'keep' &&
      (wasteRatio >= 0.5 || (medDur !== null && sp.durationMs >= medDur * 2.5 && sp.durationMs >= 200)),
  }));

  const taintedSpans = applyRootCauseTainting(withWaste);
  const fullSpans = opts.enrich === false ? taintedSpans : enrichSpansWithEvents(taintedSpans, records);
  const { title, goal, guardrails } = extractReadableRunTitle(runRow, records, spanRows);

  const rootCauseCount = fullSpans.filter((s) => s.taintRole === 'ROOT_CAUSE_FAIL').length;
  const propagatedCount = fullSpans.filter((s) => s.taintRole === 'PROPAGATED_FAIL').length;

  const leadPlanRec = records.find((r) => r.event === 'lead_plan') ?? null;
  const flowStartRec = records.find((r) => r.event === 'flow_start') ?? null;
  const evalDimensions =
    safeJsonParse(runRow.eval_dimensions_json) ??
    (Array.isArray(leadPlanRec?.payload?.evalDimensions)
      ? leadPlanRec.payload.evalDimensions
      : Array.isArray(flowStartRec?.payload?.evalDimensions)
        ? flowStartRec.payload.evalDimensions
        : null);
  const roster =
    safeJsonParse(runRow.roster_json) ??
    (Array.isArray(leadPlanRec?.payload?.roster)
      ? leadPlanRec.payload.roster
      : Array.isArray(flowStartRec?.payload?.roster)
        ? flowStartRec.payload.roster
        : []);
  const leadAgentId = runRow.lead_agent_id ?? leadPlanRec?.payload?.leadAgent?.agentId ?? null;
  const leadAgent =
    leadPlanRec?.payload?.leadAgent ??
    flowStartRec?.payload?.leadAgent ??
    (leadAgentId && Array.isArray(roster)
      ? roster.find((a) => a.agentId === leadAgentId) ?? {
          agentId: leadAgentId,
          agentRole: 'lead',
          agentName: '主 Agent 指挥官',
        }
      : null);
  const leadPlanSummary =
    typeof leadPlanRec?.payload?.planSummary === 'string'
      ? leadPlanRec.payload.planSummary
      : typeof flowStartRec?.payload?.leadPlanSummary === 'string'
        ? flowStartRec.payload.leadPlanSummary
        : null;

  const run = {
    runId: runRow.run_id,
    title,
    goal,
    guardrails,
    leadAgentId,
    leadAgent,
    leadPlanSummary,
    roster: Array.isArray(roster) ? roster : [],
    evalDimensions: Array.isArray(evalDimensions) ? evalDimensions : null,
    cwd: runRow.cwd,
    strategyMode: runRow.strategy_mode,
    status: runRow.status,
    stopReason: runRow.stop_reason ?? null,
    initialTreeSha: runRow.initial_tree_sha ?? null,
    bestTreeSha: runRow.best_tree_sha ?? null,
    metricName: runRow.metric_name ?? null,
    metricDirection: runRow.metric_direction ?? null,
    logPath: runRow.log_path ?? null,
    startedAt: runRow.started_at,
    finishedAt: runRow.finished_at ?? null,
    totalSteps,
    keptCount,
    resetCount,
    holdCount,
    quarantineCount,
    stoppedCount,
    rootCauseCount,
    propagatedCount,
    bestMetric,
    wasteRatio,
    totalTokens,
    totalDurationMs,
  };

  return { run, spans: fullSpans };
}

/**
 * Reconstruct how a run was created ("怎么创建的") + sub-agent call lineage.
 * @param {Record<string, any>} run
 * @param {Array<Record<string, any>>} records
 * @param {Array<Record<string, any>>} spans
 */
export function buildCreationContext(run, records, spans) {
  const leadPlanRec = records.find((r) => r.event === 'lead_plan') ?? null;
  const leadReplans = records.filter((r) => r.event === 'lead_replan');
  const flowStart = records.find((r) => r.event === 'flow_start') ?? null;
  const flowResumes = records.filter((r) => r.event === 'flow_resume');
  const watchdogRecoveries = records.filter((r) => r.event === 'watchdog_recovery');
  const latestResume = flowResumes.length > 0 ? flowResumes[flowResumes.length - 1] : null;
  const flowEnd = [...records].reverse().find((r) => r.event === 'flow_end') ?? null;
  const callStarts = records.filter((r) => r.event === 'call_start');
  const callEndByCallId = new Map(
    records.filter((r) => r.event === 'call_end' && r.callId).map((r) => [r.callId, r.payload?.data ?? {}])
  );

  const fsPayload = flowStart?.payload && typeof flowStart.payload === 'object' ? flowStart.payload : null;
  const latestStratPayload =
    latestResume?.payload?.strategy && typeof latestResume.payload.strategy === 'object'
      ? latestResume.payload.strategy
      : fsPayload?.strategy && typeof fsPayload.strategy === 'object'
        ? fsPayload.strategy
        : null;
  const strategy = latestStratPayload
    ? sanitizePayload(latestStratPayload)
    : { mode: run.strategyMode };

  const flowIds = Array.isArray(fsPayload?.flowIds)
    ? fsPayload.flowIds.map((x) => String(x))
    : [...new Set(spans.map((s) => s.flowId))];

  const invocations = callStarts.map((rec, idx) => {
    const p = rec.payload && typeof rec.payload === 'object' ? rec.payload : {};
    const endData = rec.callId ? callEndByCallId.get(rec.callId) ?? {} : {};
    const parsedPrompt = extractDispatchContext(p);
    const meta = p.metadata && typeof p.metadata === 'object' ? p.metadata : {};
    return {
      seq: rec.seq ?? idx + 1,
      ts: rec.ts ?? null,
      callId: rec.callId ?? null,
      parentCallId: p.parentCallId ?? endData.parentCallId ?? null,
      stepIndex: meta.stepIndex ?? p.attempt ?? idx + 1,
      flowId: meta.flowId ?? meta.phase ?? null,
      agentId: meta.agentId ?? null,
      agentRole: meta.agentRole ?? 'worker',
      agentName: meta.agentName ?? null,
      assignedBy: meta.assignedBy ?? null,
      profileName: p.profileName ?? endData.profileName ?? null,
      driverKind: endData.driverKind ?? null,
      model: endData.model ?? p.model ?? null,
      sessionId: endData.sessionId ?? p.sessionId ?? null,
      durationMs: typeof endData.durationMs === 'number' ? endData.durationMs : null,
      totalTokens: endData.usage?.totalTokens ?? null,
      promptTitle: parsedPrompt.title,
      promptPreview: parsedPrompt.goal ?? parsedPrompt.raw,
    };
  });

  const profilesUsed = [
    ...new Set([
      ...invocations.map((i) => i.profileName).filter(Boolean),
      ...spans.map((s) => s.profileName).filter(Boolean),
    ]),
  ];
  const modelsUsed = [
    ...new Set([
      ...invocations.map((i) => i.model).filter(Boolean),
      ...spans.map((s) => s.model).filter(Boolean),
    ]),
  ];

  const leadPlan = leadPlanRec?.payload
    ? {
        leadAgent: leadPlanRec.payload.leadAgent ?? run.leadAgent ?? null,
        planSummary: leadPlanRec.payload.planSummary ?? run.leadPlanSummary ?? null,
        profileName: leadPlanRec.payload.profileName ?? null,
        model: leadPlanRec.payload.model ?? null,
        durationMs: leadPlanRec.payload.durationMs ?? null,
        totalTokens: leadPlanRec.payload.totalTokens ?? null,
        declared: Boolean(leadPlanRec.payload.declared),
      }
    : null;

  const firstWorkerCallStart =
    callStarts.find(
      (r) =>
        r.payload?.metadata?.agentRole !== 'lead' &&
        r.payload?.metadata?.agentRole !== 'reviewer'
    ) ??
    callStarts[0] ??
    null;
  const firstRoundPrompt = extractDispatchContext(firstWorkerCallStart?.payload);
  const firstRoundMeta =
    firstWorkerCallStart?.payload?.metadata &&
    typeof firstWorkerCallStart.payload.metadata === 'object'
      ? firstWorkerCallStart.payload.metadata
      : {};
  const firstRoundEnd = firstWorkerCallStart?.callId
    ? callEndByCallId.get(firstWorkerCallStart.callId) ?? {}
    : {};
  const firstRoundInput = firstWorkerCallStart
    ? {
        callId: firstWorkerCallStart.callId ?? null,
        ts: firstWorkerCallStart.ts ?? null,
        flowId: firstRoundMeta.flowId ?? flowIds[0] ?? null,
        agentId: firstRoundMeta.agentId ?? null,
        agentName: firstRoundMeta.agentName ?? null,
        assignedBy: firstRoundMeta.assignedBy ?? null,
        profileName: firstWorkerCallStart.payload?.profileName ?? firstRoundEnd.profileName ?? null,
        model: firstRoundEnd.model ?? firstWorkerCallStart.payload?.model ?? null,
        title: firstRoundPrompt.title ?? run.title ?? null,
        goal: firstRoundPrompt.goal ?? run.goal ?? null,
        guardrails: firstRoundPrompt.guardrails ?? run.guardrails ?? null,
        dispatchPrompt: firstRoundPrompt.raw ?? null,
      }
    : null;

  return {
    hasFlowStart: Boolean(flowStart),
    hasEventsLog: records.length > 0,
    logPath: run.logPath,
    title: run.title,
    goal: run.goal,
    leadAgent: run.leadAgent ?? null,
    leadPlan,
    firstRoundInput,
    roster: run.roster ?? [],
    evalDimensions: run.evalDimensions ?? null,
    cwd: fsPayload?.cwd ?? run.cwd,
    initialTreeSha: fsPayload?.initialTreeSha ?? run.initialTreeSha,
    enableSnapshot:
      typeof fsPayload?.enableSnapshot === 'boolean'
        ? fsPayload.enableSnapshot
        : Boolean(run.initialTreeSha),
    flowIds,
    strategy,
    metricName: run.metricName,
    metricDirection: run.metricDirection,
    profilesUsed,
    modelsUsed,
    startedAt: flowStart?.ts ?? run.startedAt,
    finishedAt: flowEnd?.ts ?? run.finishedAt,
    resumeCount: flowResumes.length,
    recoveryCount: watchdogRecoveries.length,
    replanCount: leadReplans.length,
    eventCount: records.length,
    invocations: invocations.slice(0, 50),
  };
}

/**
 * Paginated, byte-bounded reader for events.jsonl with explicit actorRole labels.
 * @param {string} runId
 * @param {string | null} logPath
 * @param {{ afterSeq?: number, limit?: number, eventType?: string, records?: Array<Record<string, any>> }} [opts]
 */
export function readRunEventsPage(runId, logPath, opts = {}) {
  const afterSeq = Number.isInteger(opts.afterSeq) && opts.afterSeq >= 0 ? opts.afterSeq : 0;
  const limit = Number.isInteger(opts.limit) ? Math.min(Math.max(opts.limit, 1), 200) : 80;
  const eventType =
    typeof opts.eventType === 'string' && VALID_EVENT_TYPES.has(opts.eventType)
      ? opts.eventType
      : 'all';

  const allRecords = Array.isArray(opts.records) ? opts.records : parseJsonlRecords(logPath);
  /** @type {Map<string, string>} */
  const callRoleByCallId = new Map();
  let lastSeq = afterSeq;
  for (const r of allRecords) {
    if (typeof r.seq === 'number' && r.seq > lastSeq) lastSeq = r.seq;
    if (r.event === 'call_start' && r.callId && typeof r.payload?.metadata?.agentRole === 'string') {
      callRoleByCallId.set(r.callId, r.payload.metadata.agentRole);
    }
  }

  const matched = allRecords.filter((r) => {
    const seqNum = typeof r.seq === 'number' ? r.seq : 0;
    if (seqNum <= afterSeq) return false;
    if (eventType !== 'all' && r.event !== eventType) return false;
    return true;
  });

  /** @type {Array<Record<string, any>>} */
  const events = [];
  let bytesUsed = 0;
  let truncatedByBudget = false;

  for (const rec of matched) {
    if (events.length >= limit) break;
    const evName = rec.event ?? 'unknown';
    const roleHint = rec.callId ? callRoleByCallId.get(rec.callId) ?? null : null;
    const item = {
      seq: rec.seq ?? null,
      ts: rec.ts ?? null,
      runId: rec.runId ?? runId,
      callId: rec.callId ?? null,
      event: evName,
      actorRole: classifyEventActor(evName, rec.payload ?? null, roleHint),
      payload: sanitizePayload(rec.payload ?? {}),
    };
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8');
    if (events.length > 0 && bytesUsed + itemBytes > MAX_EVENTS_BYTES) {
      truncatedByBudget = true;
      break;
    }
    events.push(item);
    bytesUsed += itemBytes;
  }

  const pageLastSeq =
    events.length > 0 && typeof events[events.length - 1].seq === 'number'
      ? events[events.length - 1].seq
      : lastSeq;

  return {
    runId,
    logPath,
    events,
    lastSeq: pageLastSeq,
    latestLogSeq: lastSeq,
    totalLogEvents: allRecords.length,
    totalMatched: matched.length,
    hasMore: truncatedByBudget || matched.length > events.length,
    bytes: bytesUsed,
  };
}

/**
 * Build overview payload with cross-run 2D Evaluation Health Lattice (with taintRole) and global metrics.
 * @param {{ swarmHome?: string | null, limit?: number, status?: string }} [opts]
 */
export function getSwarmOverview(opts = {}) {
  const paths = resolveSwarmPaths(opts.swarmHome ?? null);
  const configSummary = readConfigSummary(paths.configPath, paths.defaultLogDir);
  const limit = Number.isInteger(opts.limit) ? Math.min(Math.max(opts.limit, 1), 30) : 20;
  const statusFilter =
    typeof opts.status === 'string' && VALID_RUN_STATUS_FILTERS.has(opts.status)
      ? opts.status
      : 'all';

  const emptySummary = {
    totalRuns: 0,
    totalSpans: 0,
    keepCount: 0,
    resetCount: 0,
    holdCount: 0,
    quarantineCount: 0,
    stoppedCount: 0,
    rootCauseCount: 0,
    propagatedCount: 0,
    keepRate: 0,
    resetRate: 0,
    tamperFreeRate: 1,
    avgWasteRatio: 0,
    verdictBreakdown: {},
    stopReasonBreakdown: {},
  };

  if (!fs.existsSync(paths.ledgerPath)) {
    return {
      code: OBSERVER_CODES.OK,
      overview: {
        swarmHome: paths.swarmHome,
        ledgerPath: paths.ledgerPath,
        hasLedger: false,
        activeRunningCount: 0,
        statusFilter,
        configSummary,
        metricsSummary: emptySummary,
        lattice: { maxStep: 0, rows: [] },
        runs: [],
      },
    };
  }

  let db = null;
  try {
    db = new DatabaseSync(paths.ledgerPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000;');

    const runRows = /** @type {Record<string, any>[]} */ (
      statusFilter === 'all'
        ? db.prepare('SELECT * FROM runs ORDER BY started_at DESC LIMIT ?').all(limit)
        : db
            .prepare('SELECT * FROM runs WHERE status = ? ORDER BY started_at DESC LIMIT ?')
            .all(statusFilter, limit)
    );
    const spanStmt = db.prepare(
      'SELECT * FROM operator_spans WHERE run_id = ? ORDER BY step_index ASC'
    );

    let totalSpans = 0;
    let keepCount = 0;
    let resetCount = 0;
    let holdCount = 0;
    let quarantineCount = 0;
    let stoppedCount = 0;
    let rootCauseCount = 0;
    let propagatedCount = 0;
    let wasteSum = 0;
    let activeRunningCount = 0;
    let maxStep = 0;
    /** @type {Record<string, number>} */
    const verdictBreakdown = {};
    /** @type {Record<string, number>} */
    const stopReasonBreakdown = {};

    const runs = [];
    const latticeRows = [];

    for (const runRow of runRows) {
      const spanRows = /** @type {Record<string, any>[]} */ (spanStmt.all(runRow.run_id));
      const logPath = resolveEffectiveLogPath(runRow.run_id, runRow.log_path, configSummary.logDir);
      const headRecords = parseFirstCallStartFromHead(logPath);
      const { run, spans } = hydrateRunAndSpans(runRow, spanRows, headRecords, { enrich: false });
      runs.push(run);

      if (run.status === 'running') activeRunningCount += 1;
      const srKey = run.stopReason ?? (run.status === 'running' ? 'running' : 'unknown');
      stopReasonBreakdown[srKey] = (stopReasonBreakdown[srKey] ?? 0) + 1;

      totalSpans += run.totalSteps;
      keepCount += run.keptCount;
      resetCount += run.resetCount;
      holdCount += run.holdCount;
      quarantineCount += run.quarantineCount;
      stoppedCount += run.stoppedCount;
      rootCauseCount += run.rootCauseCount;
      propagatedCount += run.propagatedCount;
      wasteSum += run.wasteRatio;

      const cells = spans.map((sp) => {
        if (sp.stepIndex > maxStep) maxStep = sp.stepIndex;
        verdictBreakdown[sp.verdictClass] = (verdictBreakdown[sp.verdictClass] ?? 0) + 1;
        return {
          stepIndex: sp.stepIndex,
          spanId: sp.spanId,
          parentSpanId: sp.parentSpanId,
          flowId: sp.flowId,
          profileName: sp.profileName,
          model: sp.model,
          branchOutcome: sp.branchOutcome,
          verdictClass: sp.verdictClass,
          taintRole: sp.taintRole,
          taintSourceSpanId: sp.taintSourceSpanId,
          taintReason: sp.taintReason,
          onWinningSpine: sp.onWinningSpine,
          metricValue: sp.metricValue,
          metricDelta: sp.metricDelta,
          durationMs: sp.durationMs,
          totalTokens: sp.totalTokens,
          errorFingerprint: sp.errorFingerprint,
          summary: sp.summary,
          highWasteFlag: sp.highWasteFlag,
        };
      });

      latticeRows.push({
        runId: run.runId,
        title: run.title,
        status: run.status,
        stopReason: run.stopReason,
        strategyMode: run.strategyMode,
        cwd: run.cwd,
        metricName: run.metricName,
        metricDirection: run.metricDirection,
        bestMetric: run.bestMetric,
        wasteRatio: run.wasteRatio,
        totalSteps: run.totalSteps,
        keptCount: run.keptCount,
        rootCauseCount: run.rootCauseCount,
        propagatedCount: run.propagatedCount,
        startedAt: run.startedAt,
        cells,
      });
    }

    const totalRuns = runs.length;
    const metricsSummary = {
      totalRuns,
      totalSpans,
      keepCount,
      resetCount,
      holdCount,
      quarantineCount,
      stoppedCount,
      rootCauseCount,
      propagatedCount,
      keepRate: totalSpans === 0 ? 0 : Number((keepCount / totalSpans).toFixed(4)),
      resetRate: totalSpans === 0 ? 0 : Number((resetCount / totalSpans).toFixed(4)),
      tamperFreeRate:
        totalSpans === 0 ? 1 : Number(((totalSpans - quarantineCount) / totalSpans).toFixed(4)),
      avgWasteRatio: totalRuns === 0 ? 0 : Number((wasteSum / totalRuns).toFixed(4)),
      verdictBreakdown,
      stopReasonBreakdown,
    };

    return {
      code: OBSERVER_CODES.OK,
      overview: {
        swarmHome: paths.swarmHome,
        ledgerPath: paths.ledgerPath,
        hasLedger: true,
        activeRunningCount,
        statusFilter,
        configSummary,
        metricsSummary,
        lattice: { maxStep, rows: latticeRows },
        runs,
      },
    };
  } catch (err) {
    return {
      code: OBSERVER_CODES.LEDGER_ERROR,
      message: `failed to read ledger: ${err instanceof Error ? err.message : String(err)}`,
      overview: null,
    };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close error.
      }
    }
  }
}

/**
 * Fetch full detail for one run: hydrated run (with readable title), creation context,
 * tainted & event-enriched spans, and initial events page.
 * @param {string} runId
 * @param {{ swarmHome?: string | null, eventLimit?: number }} [opts]
 */
export function getSwarmRunDetail(runId, opts = {}) {
  if (typeof runId !== 'string' || !SAFE_ID_RE.test(runId)) {
    return {
      code: OBSERVER_CODES.INVALID_REQUEST,
      message: `invalid runId: ${String(runId)}`,
      detail: null,
    };
  }

  const paths = resolveSwarmPaths(opts.swarmHome ?? null);
  const configSummary = readConfigSummary(paths.configPath, paths.defaultLogDir);
  if (!fs.existsSync(paths.ledgerPath)) {
    return {
      code: OBSERVER_CODES.NOT_FOUND,
      message: `ledger not found at ${paths.ledgerPath}`,
      detail: null,
    };
  }

  let db = null;
  try {
    db = new DatabaseSync(paths.ledgerPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000;');
    const runRow = /** @type {Record<string, any> | undefined} */ (
      db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId)
    );
    if (!runRow) {
      return {
        code: OBSERVER_CODES.NOT_FOUND,
        message: `run not found: ${runId}`,
        detail: null,
      };
    }
    const spanRows = /** @type {Record<string, any>[]} */ (
      db.prepare('SELECT * FROM operator_spans WHERE run_id = ? ORDER BY step_index ASC').all(runId)
    );
    const effectiveLogPath = resolveEffectiveLogPath(runId, runRow.log_path, configSummary.logDir);
    const records = parseJsonlRecords(effectiveLogPath);
    const { run, spans } = hydrateRunAndSpans(runRow, spanRows, records);
    const activeStep = deriveActiveStep(run, spans, records);
    const creation = buildCreationContext({ ...run, logPath: effectiveLogPath }, records, spans);
    const eventsPage = readRunEventsPage(runId, effectiveLogPath, {
      afterSeq: 0,
      limit: opts.eventLimit ?? 80,
      eventType: 'all',
      records,
    });

    return {
      code: OBSERVER_CODES.OK,
      detail: {
        run: { ...run, logPath: effectiveLogPath },
        creation,
        spans,
        activeStep,
        eventsPage,
      },
    };
  } catch (err) {
    return {
      code: OBSERVER_CODES.LEDGER_ERROR,
      message: `failed to read run detail: ${err instanceof Error ? err.message : String(err)}`,
      detail: null,
    };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close error.
      }
    }
  }
}

/**
 * Fetch paginated/incremental events for a run.
 * @param {string} runId
 * @param {{ swarmHome?: string | null, afterSeq?: number, limit?: number, eventType?: string }} [opts]
 */
export function getSwarmRunEvents(runId, opts = {}) {
  if (typeof runId !== 'string' || !SAFE_ID_RE.test(runId)) {
    return {
      code: OBSERVER_CODES.INVALID_REQUEST,
      message: `invalid runId: ${String(runId)}`,
      eventsPage: null,
    };
  }

  const paths = resolveSwarmPaths(opts.swarmHome ?? null);
  const configSummary = readConfigSummary(paths.configPath, paths.defaultLogDir);

  /** @type {string | null} */
  let recordedLogPath = null;
  if (fs.existsSync(paths.ledgerPath)) {
    let db = null;
    try {
      db = new DatabaseSync(paths.ledgerPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 5000;');
      const row = /** @type {Record<string, any> | undefined} */ (
        db.prepare('SELECT log_path FROM runs WHERE run_id = ?').get(runId)
      );
      if (row && typeof row.log_path === 'string') {
        recordedLogPath = row.log_path;
      }
    } catch {
      // Fallback to default logDir path below.
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // Ignore close error.
        }
      }
    }
  }

  const effectiveLogPath = resolveEffectiveLogPath(runId, recordedLogPath, configSummary.logDir);
  if (!fs.existsSync(effectiveLogPath)) {
    return {
      code: OBSERVER_CODES.NOT_FOUND,
      message: `events log not found for run: ${runId}`,
      eventsPage: null,
    };
  }

  const eventsPage = readRunEventsPage(runId, effectiveLogPath, opts);
  return {
    code: OBSERVER_CODES.OK,
    eventsPage,
  };
}
