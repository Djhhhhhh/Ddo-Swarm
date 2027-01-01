import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { ROOT_NODE_ID, shortSha, taintMeta, verdictLabel } from './dag-model.js';
import { createDagController } from './dag-renderer.js';

const app = new App({ name: 'Ddo-Swarm', version: '0.1.0' }, {});

const state = {
  overview: null,
  selectedRunId: null,
  focusedSpanId: null,
  detail: null,
  events: [],
  lastSeq: 0,
  hasMoreEvents: false,
  actorFilter: 'all',
  dropdownOpen: false,
  loading: true,
  error: null,
  toast: '',
  hostCapabilities: {},
  lastDataSignature: '',
  knownRunIds: new Set(),
  drawerSpanId: null,
  drawerTab: 'dispatch',
  rootDrawerTab: 'input',
};

let pollTimer = null;
let pollInFlight = false;
let syncEpoch = 0;
let pendingRenderAfterDropdown = false;

/** Partitioned DOM slots and per-slot signature cache to eliminate full-page rebuild flicker. */
let shellMounted = false;
let dagController = null;
const slots = {
  topbar: null,
  notice: null,
  empty: null,
  flow: null,
  hero: null,
  dagWrap: null,
  dagSubtitle: null,
  lattice: null,
  metric: null,
  steps: null,
  config: null,
  events: null,
  drawerBackdrop: null,
  stepDrawer: null,
};
const slotSigs = {
  topbar: '',
  notice: '',
  mode: '',
  hero: '',
  dag: '',
  lattice: '',
  metric: '',
  steps: '',
  config: '',
  events: '',
};

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function shortTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function repoBaseName(cwd) {
  if (!cwd) return '—';
  const parts = String(cwd).replace(/\/+$/, '').split(/[/\\]/);
  return parts[parts.length - 1] || cwd;
}

function stopReasonText(stopReason) {
  const map = {
    target_reached: '已达到目标',
    max_steps: '达到步数上限',
    timebox_exceeded: '达到时间上限',
    same_error_loop: '同类错误保护停止',
    no_change_loop: '连续无改动停止',
    eval_tampered: '评测文件被修改已拦截',
    watchdog_stopped: '触发安全保护暂停',
  };
  return map[stopReason] ?? '';
}

function statusMeta(status, stopReason) {
  if (status === 'running') return { label: '运行中', dot: 'accent' };
  if (status === 'tampered' || stopReason === 'eval_tampered') {
    return { label: '已拦截异常修改', dot: 'err' };
  }
  if (status === 'completed' && stopReason === 'target_reached') {
    return { label: '达标完成', dot: 'ok' };
  }
  if (status === 'completed') return { label: '已完成', dot: 'ok' };
  if (status === 'stopped') {
    const why = stopReasonText(stopReason);
    return { label: why ? `已暂停 · ${why}` : '已暂停', dot: 'warn' };
  }
  if (status === 'failed') return { label: '执行异常', dot: 'err' };
  return { label: status || '未知', dot: 'muted' };
}

function actorMeta(actorRole) {
  if (actorRole === 'lead' || actorRole === 'orchestrator') return { label: '主 Agent', dot: 'accent' };
  if (actorRole === 'reviewer') return { label: '独立评审', dot: 'hold' };
  if (actorRole === 'verifier') return { label: '宿主机裁判', dot: 'ok' };
  return { label: '执行子 Agent', dot: 'purple' };
}

function dimKindMeta(kind) {
  if (kind === 'hard_metric') return { label: '硬指标', cls: 'kind-metric' };
  if (kind === 'llm_judge') return { label: '独立评审', cls: 'kind-judge' };
  return { label: '硬探针', cls: 'kind-check' };
}

function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function formatTokens(tok) {
  if (typeof tok !== 'number' || !Number.isFinite(tok) || tok <= 0) return '—';
  return tok.toLocaleString('en-US');
}

function strategyLabel(mode, windowSize) {
  if (mode === 'window') return `窗口验收（每 ${windowSize ?? 2} 步）`;
  return '优留劣退';
}

function truncateText(text, maxChars = 180) {
  const s = String(text ?? '').trim();
  if (!s) return '';
  return s.length > maxChars ? `${s.slice(0, maxChars)}…` : s;
}

/**
 * Strip markdown markup into clean readable single-line summary text (for Hero intro & collapsed rows).
 */
function stripMarkdownToPlain(text) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/^#+\s*/gm, '')
    .replace(/\$([^$]+)\$/g, (_, m) =>
      m
        .replace(/\\log/g, 'log')
        .replace(/\\alpha/g, 'α')
        .replace(/\\times/g, '×')
        .replace(/\\/g, '')
    )
    .replace(/\s+/g, ' ')
    .trim();
}

function resolveFullTaskSpec(run, spans) {
  let goal = String(run?.goal ?? '').trim();
  let guardrails = String(run?.guardrails ?? '').trim();
  const firstPrompt = String(spans?.[0]?.dispatchPrompt ?? '').trim();
  // Defensive recovery: if an already-running MCP server process returned an older 420-char truncated goal,
  // recover the complete goal & guardrails directly from Step #1's full dispatchPrompt.
  if (firstPrompt && (!goal || goal.endsWith('…') || goal.endsWith('...') || !guardrails)) {
    const rest = firstPrompt
      .replace(/^#\s*(?:原子流派发[：:]|AtomicFlow Dispatch:)[^\n]*\n+/, '')
      .trim();
    const firstH2 = rest.search(/^##\s+/m);
    const extractedGoal = (firstH2 >= 0 ? rest.slice(0, firstH2) : rest).trim();
    if (extractedGoal && extractedGoal.length > goal.length) {
      goal = extractedGoal;
    }
    if (!guardrails) {
      const grMatch = rest.match(
        /##\s*(?:护栏与规则|Guardrails[^\n]*)[^\n]*\n([\s\S]*?)(?:\n##\s+|$)/i
      );
      if (grMatch && grMatch[1].trim()) {
        guardrails = grMatch[1].trim();
      }
    }
  }
  return { goal, guardrails };
}

function extractGoalPreview(rawGoal) {
  const src = String(rawGoal ?? '').replace(/\r\n/g, '\n').trim();
  if (!src) return { preview: '', hasMore: false };
  const firstPara = src.split(/\n\s*\n/)[0] ?? src;
  const cleanFirst = stripMarkdownToPlain(firstPara);
  const fullClean = stripMarkdownToPlain(src);
  const preview = cleanFirst.length > 140 ? `${cleanFirst.slice(0, 140)}…` : cleanFirst;
  const hasMore = src.includes('\n') || fullClean.length > preview.length + 8;
  return { preview, hasMore };
}

/**
 * Safe lightweight Markdown inline renderer (HTML-escaped first, zero pill/card boxes).
 */
function formatInlineMd(rawLine) {
  const parts = String(rawLine ?? '').split(/(`[^`]+`)/g);
  return parts
    .map((part) => {
      if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
        return `<code class="md-inline-code">${esc(part.slice(1, -1))}</code>`;
      }
      let safe = esc(part);
      // Clean [filename](file:///...) or [label](url) -> crisp filename without raw file:// path noise
      safe = safe.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<span class="md-file">$1</span>');
      // Bold **text**
      safe = safe.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      // Clean simple inline math $O(n \log n)$ -> readable math text
      safe = safe.replace(/\$([^$]{1,48})\$/g, (_, expr) =>
        expr
          .replace(/\\log/g, 'log')
          .replace(/\\alpha/g, 'α')
          .replace(/\\times/g, '×')
          .replace(/\\le/g, '≤')
          .replace(/\\ge/g, '≥')
          .replace(/\\/g, '')
      );
      return safe;
    })
    .join('');
}

/**
 * Render agent output / dispatch prompt / task goal with clear visual hierarchy:
 * headings, distinct numbered blocks, cleanly indented sub-bullets, and spacious paragraphs.
 */
function renderRichMarkdown(rawText, { stripLeadingTitle = false } = {}) {
  let src = String(rawText ?? '').replace(/\r\n/g, '\n').trim();
  if (!src) return '<p class="md-p muted">（无内容）</p>';
  if (stripLeadingTitle) {
    src = src.replace(/^#\s+(?:原子流派发[：:]|AtomicFlow Dispatch:)[^\n]*\n+/, '').trim();
  }

  const lines = src.split('\n');
  const html = [];
  let inCode = false;
  let codeBuf = [];
  let paraBuf = [];
  let insideOrderedGroup = false;

  const flushPara = () => {
    if (paraBuf.length === 0) return;
    html.push(`<p class="md-p">${paraBuf.map((l) => formatInlineMd(l)).join('<br>')}</p>`);
    paraBuf = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      flushPara();
      if (!inCode) {
        inCode = true;
        codeBuf = [];
      } else {
        html.push(`<pre class="md-code">${esc(codeBuf.join('\n'))}</pre>`);
        inCode = false;
        codeBuf = [];
      }
      continue;
    }
    if (inCode) {
      codeBuf.push(line);
      continue;
    }
    if (!trimmed) {
      flushPara();
      continue;
    }
    const hMatch = trimmed.match(/^#{1,4}\s+(.+)$/);
    if (hMatch) {
      flushPara();
      insideOrderedGroup = false;
      html.push(`<div class="md-h">${formatInlineMd(hMatch[1])}</div>`);
      continue;
    }
    const indentSpaces = line.length - line.trimStart().length;
    const olMatch = trimmed.match(/^(\d+)[.)]\s+(.+)$/);
    if (olMatch && indentSpaces < 2) {
      flushPara();
      insideOrderedGroup = true;
      html.push(
        `<div class="md-ol-item"><span class="md-ol-num">${esc(olMatch[1])}.</span><span>${formatInlineMd(olMatch[2])}</span></div>`
      );
      continue;
    }
    const ulMatch = trimmed.match(/^[-*•]\s+(.+)$/);
    if (ulMatch) {
      flushPara();
      const cls =
        indentSpaces >= 5
          ? 'is-deep'
          : indentSpaces >= 2 || insideOrderedGroup
            ? 'is-nested'
            : '';
      html.push(
        `<div class="md-ul-item ${cls}"><span class="md-bullet">·</span><span>${formatInlineMd(ulMatch[1])}</span></div>`
      );
      continue;
    }
    insideOrderedGroup = false;
    paraBuf.push(trimmed);
  }
  flushPara();
  if (inCode && codeBuf.length > 0) {
    html.push(`<pre class="md-code">${esc(codeBuf.join('\n'))}</pre>`);
  }
  return `<div class="md-prose">${html.join('')}</div>`;
}

/**
 * Render verifier output cleanly inside its dedicated tab: clear summary + full color-coded log lines.
 */
function renderVerifierPanel(sp, verdictShort) {
  const raw = String(sp.summary ?? '').replace(/\r\n/g, '\n').trim();
  const lockStatus =
    sp.evalDigestOk !== false
      ? '<span class="tone-ok">完好</span>'
      : `<span class="tone-err">被篡改（${esc((sp.tamperedPaths ?? []).join(', '))}）</span>`;

  const metaLine = `
    <div class="step-panel-meta">
      <span>判定：<strong style="color:var(--fg);font-weight:600;">${esc(verdictShort)}</strong></span>
      <span>·</span>
      <span>防篡改指纹锁：${lockStatus}</span>
      ${sp.errorFingerprint ? `<span>·</span><span class="tone-err mono">错误指纹 ${esc(sp.errorFingerprint)}</span>` : ''}
    </div>
  `;

  let dimsHtml = '';
  if (Array.isArray(sp.evalResults) && sp.evalResults.length > 0) {
    const dimItems = sp.evalResults
      .map((dr) => {
        const km = dimKindMeta(dr.kind);
        const dot =
          dr.status === 'pass'
            ? 'ok'
            : dr.status === 'warn'
              ? 'warn'
              : dr.status === 'skipped'
                ? 'muted'
                : 'err';
        const statusText =
          dr.status === 'pass'
            ? dr.metricValue != null
              ? `通过 (${dr.metricValue}${dr.metricDelta != null ? ` / ${dr.metricDelta >= 0 ? '+' : ''}${dr.metricDelta}` : ''})`
              : '通过'
            : dr.status === 'warn'
              ? '警示'
              : dr.status === 'skipped'
                ? '已跳过'
                : dr.status === 'tampered'
                  ? '被篡改'
                  : '未通过';
        const detailLine = dr.evidence || dr.rationale || dr.summary || '';
        return `
          <div class="dim-audit-item">
            <div class="dim-audit-head">
              <span class="dim-audit-title">
                <span class="dot ${dot}"></span>
                <strong>${esc(dr.name)}</strong>
                <span class="dim-kind-tag ${km.cls}">${esc(km.label)}</span>
                <span class="dim-block-tag">${dr.blocking ? '必过' : '警示'}</span>
              </span>
              <span class="mono" style="font-size:11.5px;">${esc(statusText)}</span>
            </div>
            ${detailLine ? `<div class="dim-audit-detail">${esc(detailLine)}</div>` : ''}
            ${dr.evidence && dr.rationale && dr.evidence !== dr.rationale ? `<div class="dim-audit-detail muted">理由：${esc(dr.rationale)}</div>` : ''}
          </div>
        `;
      })
      .join('');
    dimsHtml = `<div class="dim-audit-list">${dimItems}</div>`;
  }

  if (!raw && !dimsHtml) {
    return `${metaLine}<p class="step-verdict-line muted">暂无宿主机裁判验收输出。</p>`;
  }

  if (!raw) {
    return `${metaLine}${dimsHtml}`;
  }

  const lines = raw.split('\n').filter((l) => l.trim().length > 0);
  if (lines.length <= 2 && raw.length <= 220) {
    return `${metaLine}${dimsHtml}<p class="step-verdict-line">${esc(raw)}</p>`;
  }

  const coloredLines = lines
    .map((line) => {
      let cls = '';
      if (/---\s*PASS|^PASS\b/.test(line)) cls = 'is-ok';
      else if (/---\s*FAIL|^FAIL\b|Error|undefined:|AssertionError|SyntaxError|tampered/i.test(line)) cls = 'is-err';
      else if (/^===\s*RUN/.test(line)) cls = 'is-muted';
      return `<div class="plain-log-line ${cls}">${esc(line)}</div>`;
    })
    .join('');

  return `${metaLine}${dimsHtml}<div class="plain-log">${coloredLines}</div>`;
}

const PAYLOAD_KEY_LABELS = {
  stepIndex: '步序',
  flowId: '阶段',
  flowIds: '执行阶段',
  flowTitle: '任务标题',
  flowGoal: '任务目标',
  profileName: '执行配置',
  model: '模型',
  driverKind: '驱动',
  status: '状态',
  stopReason: '结束原因',
  branchOutcome: '主干裁决',
  verdictClass: '验收判定',
  metricName: '指标名',
  metricValue: '指标值',
  metricDelta: '指标变化',
  bestMetric: '当前最优',
  summary: '摘要',
  outputText: '执行输出',
  durationMs: '耗时',
  totalTokens: 'Token 数',
  initialTreeSha: '初始快照',
  preTreeSha: '变更前快照',
  postTreeSha: '变更后快照',
  bestTreeSha: '最优快照',
  strategy: '演化策略',
  attempt: '尝试次数',
  maxAttempts: '最大次数',
  fromProfile: '原配置',
  toProfile: '切换配置',
  resumedFromStep: '续跑起点',
  resetToBest: '复位到最优',
  workspaceModifiedExternally: '外部手改',
  evalDigestOk: '指纹锁',
  tamperedPaths: '异常改动路径',
  errorFingerprint: '错误指纹',
  cwd: '仓库路径',
};

function flattenPayloadEntries(obj, prefix = '', out = []) {
  if (obj == null || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null || v === '') continue;
    const pathKey = prefix ? `${prefix}.${k}` : k;
    const label = PAYLOAD_KEY_LABELS[k] ?? pathKey;
    if (Array.isArray(v)) {
      if (v.length === 0) continue;
      const allPrim = v.every((x) => x == null || typeof x !== 'object');
      if (allPrim) {
        out.push({ label, value: v.join('、'), mono: false });
      } else {
        out.push({ label, value: `共 ${v.length} 项`, mono: false });
      }
    } else if (typeof v === 'object') {
      // Unwrap nested data / metadata / input / strategy cleanly instead of dumping JSON blobs
      if (['data', 'metadata', 'strategy', 'input', 'usage'].includes(k)) {
        flattenPayloadEntries(v, '', out);
      } else {
        const subPairs = Object.entries(v)
          .filter(([, sv]) => sv != null && sv !== '')
          .slice(0, 6)
          .map(([sk, sv]) => `${PAYLOAD_KEY_LABELS[sk] ?? sk}: ${typeof sv === 'object' ? '…' : sv}`);
        if (subPairs.length > 0) {
          out.push({ label, value: subPairs.join(' · '), mono: false });
        }
      }
    } else {
      let valStr = String(v);
      let isMono = false;
      if (k === 'durationMs' && typeof v === 'number') {
        valStr = formatDuration(v);
        isMono = true;
      } else if (k.endsWith('TreeSha') && valStr.length > 10) {
        valStr = shortSha(valStr);
        isMono = true;
      } else if (k === 'prompt' || k === 'outputText') {
        valStr = truncateText(stripMarkdownToPlain(valStr), 260);
      } else if (typeof v === 'boolean') {
        valStr = v ? '是' : '否';
      } else if (typeof v === 'number' || /^[a-f0-9_-]{8,}$/i.test(valStr)) {
        isMono = true;
      }
      out.push({ label, value: truncateText(valStr, 260), mono: isMono });
    }
  }
  return out;
}

/**
 * Render event payload as clean unboxed key-value rows (ZERO JSON card box!).
 */
function renderReadablePayload(payload) {
  const entries = flattenPayloadEntries(payload ?? {});
  if (entries.length === 0) {
    return '<div class="prop-tree"><span class="muted" style="font-size:12px;">无附加字段</span></div>';
  }
  const rows = entries
    .map(
      (item) => `
      <div class="prop-row">
        <span class="prop-k" title="${esc(item.label)}">${esc(item.label)}</span>
        <span class="prop-v ${item.mono ? 'is-mono' : ''}">${esc(item.value)}</span>
      </div>
    `
    )
    .join('');
  return `<div class="prop-tree">${rows}</div>`;
}

function computeDagSignature(run, spans, activeStep) {
  const spansSig = (spans ?? [])
    .map(
      (s) =>
        `${s.spanId}:${s.branchOutcome}:${s.taintRole}:${s.onWinningSpine ? 1 : 0}:${s.taintSourceSpanId ?? ''}:${s.metricValue ?? ''}:${s.metricDelta ?? ''}:${s.highWasteFlag ? 1 : 0}:${s.isResumedStep ? 1 : 0}:${s.isRecoveryStep ? 1 : 0}`
    )
    .join('|');
  const actSig = activeStep
    ? `${activeStep.spanId}:${activeStep.callId}:${activeStep.phase}:${activeStep.parentSpanId ?? ''}:${activeStep.profileName ?? ''}:${activeStep.model ?? ''}`
    : '';
  return `${run?.runId ?? ''}:${run?.status ?? ''}:${run?.initialTreeSha ?? ''}:${run?.bestTreeSha ?? ''}::${spansSig}::${actSig}`;
}

function computeSignature(ov, detail, eventsCount, lastSeq) {
  const runsSig = (ov?.runs ?? [])
    .map((r) => `${r.runId}:${r.status}:${r.totalSteps}:${r.bestMetric ?? ''}`)
    .join('|');
  const dagSig = computeDagSignature(detail?.run, detail?.spans, detail?.activeStep);
  return `${runsSig}::${dagSig}::${eventsCount}:${lastSeq}`;
}

/**
 * Single-Run 4-Dimension Evaluation Lattice (strictly scoped to THIS run only!).
 */
function renderSingleRunEvaluationLattice(run, spans) {
  if (spans.length === 0) {
    return '<div class="muted" style="font-size:12px;">等待首步验收数据…</div>';
  }

  const colHeads = spans
    .map(
      (sp) =>
        `<th>Step #${sp.stepIndex}${sp.metricValue != null ? ` <span class="mono" style="color:var(--fg);">(${sp.metricValue})</span>` : ''}</th>`
    )
    .join('');

  const dynamicDims = Array.isArray(run?.evalDimensions) && run.evalDimensions.length > 0 ? run.evalDimensions : null;

  if (dynamicDims) {
    const rows = [
      {
        num: '00',
        name: '防篡改指纹锁',
        kindHtml: '<span class="dim-kind-tag kind-check">硬守卫</span>',
        evalCell: (sp) =>
          sp.evalDigestOk !== false
            ? { dot: 'ok', text: '完好' }
            : { dot: 'err', text: '被篡改' },
      },
      ...dynamicDims.map((dim, idx) => {
        const km = dimKindMeta(dim.kind);
        const blocking = dim.blocking !== undefined ? dim.blocking : dim.kind !== 'llm_judge';
        return {
          num: String(idx + 1).padStart(2, '0'),
          name: dim.name || dim.id,
          kindHtml: `<span class="dim-kind-tag ${km.cls}">${esc(km.label)}</span><span class="dim-block-tag">${blocking ? '必过' : '警示'}</span>`,
          evalCell: (sp) => {
            const resList = Array.isArray(sp.evalResults) ? sp.evalResults : [];
            const dr = resList.find((x) => x.id === dim.id);
            if (!dr) {
              if (sp.evalDigestOk === false) return { dot: 'err', text: '已熔断' };
              return { dot: 'muted', text: '—' };
            }
            if (dr.status === 'tampered') return { dot: 'err', text: '被篡改' };
            if (dr.status === 'skipped') return { dot: 'muted', text: '已跳过' };
            if (dr.status === 'pass') {
              if (dr.metricValue != null) {
                const deltaStr =
                  dr.metricDelta != null
                    ? ` (${dr.metricDelta >= 0 ? '+' : ''}${dr.metricDelta})`
                    : '';
                return { dot: 'ok', text: `${dr.metricValue}${deltaStr}` };
              }
              return { dot: 'ok', text: '通过' };
            }
            if (dr.status === 'warn') {
              return {
                dot: 'warn',
                text: dr.metricValue != null ? `警示 ${dr.metricValue}` : '警示',
              };
            }
            if (dr.metricValue != null) {
              return { dot: 'err', text: `未过 (${dr.metricValue})` };
            }
            return { dot: 'err', text: '未通过' };
          },
        };
      }),
    ];

    const bodyRows = rows
      .map((dim) => {
        const tds = spans
          .map((sp) => {
            const res = dim.evalCell(sp);
            return `<td><button class="lattice-cell ${res.dot}" data-jump-span="${esc(sp.spanId)}"><span class="dot ${res.dot}"></span><span>${esc(res.text)}</span></button></td>`;
          })
          .join('');
        return `<tr><td class="dim-name"><span class="dim-num">${dim.num}</span>${esc(dim.name)} ${dim.kindHtml}</td>${tds}</tr>`;
      })
      .join('');

    return `
      <div class="scroll-x">
        <table class="clean">
          <thead><tr><th class="dim-col">任务专属动态评估维度</th>${colHeads}</tr></thead>
          <tbody>${bodyRows}</tbody>
        </table>
      </div>
    `;
  }

  // Backward-compatible legacy 4-dimension view for older runs without evalDimensions.
  const dimensions = [
    {
      num: '01',
      name: '防篡改指纹锁',
      evalCell: (sp) =>
        sp.evalDigestOk !== false
          ? { dot: 'ok', text: '完好' }
          : { dot: 'err', text: '被篡改' },
    },
    {
      num: '02',
      name: '编译与运行健康',
      evalCell: (sp) => {
        if (sp.evalDigestOk === false) return { dot: 'muted', text: '已熔断' };
        if (sp.verdictClass === 'ENV_OR_COMPILE_BROKEN') return { dot: 'err', text: '编译/环境错' };
        return { dot: 'ok', text: '正常退出' };
      },
    },
    {
      num: '03',
      name: '断言与指标达标',
      evalCell: (sp) => {
        if (sp.evalDigestOk === false || sp.verdictClass === 'ENV_OR_COMPILE_BROKEN') {
          return { dot: 'muted', text: '未到达' };
        }
        if (sp.verdictClass === 'PASS_IMPROVED') {
          return {
            dot: 'ok',
            text: sp.metricDelta != null ? `提升 ${sp.metricDelta >= 0 ? '+' : ''}${sp.metricDelta}` : '达标提升',
          };
        }
        if (sp.verdictClass === 'PASS') return { dot: 'ok', text: '通过' };
        if (sp.verdictClass === 'METRIC_REGRESSED') {
          return {
            dot: 'warn',
            text: sp.metricDelta != null ? `退化 ${sp.metricDelta >= 0 ? '+' : ''}${sp.metricDelta}` : '指标退化',
          };
        }
        return { dot: 'warn', text: '断言未过' };
      },
    },
    {
      num: '04',
      name: '主干采纳与染色',
      evalCell: (sp) => {
        const tm = taintMeta(sp.taintRole);
        return { dot: tm.dot, text: tm.label };
      },
    },
  ];

  const bodyRows = dimensions
    .map((dim) => {
      const tds = spans
        .map((sp) => {
          const res = dim.evalCell(sp);
          return `<td><button class="lattice-cell ${res.dot}" data-jump-span="${esc(sp.spanId)}"><span class="dot ${res.dot}"></span><span>${esc(res.text)}</span></button></td>`;
        })
        .join('');
      return `<tr><td class="dim-name"><span class="dim-num">${dim.num}</span>${esc(dim.name)}</td>${tds}</tr>`;
    })
    .join('');

  return `
    <div class="scroll-x">
      <table class="clean">
        <thead><tr><th class="dim-col">评估硬门禁维度（传统兼容）</th>${colHeads}</tr></thead>
        <tbody>${bodyRows}</tbody>
      </table>
    </div>
  `;
}

function eventTitle(evName) {
  const map = {
    lead_plan: '主 Agent 动态规划',
    lead_replan: '主 Agent 复盘改派',
    flow_start: '流程启动',
    flow_resume: '原地续跑',
    watchdog_recovery: '看门狗纠偏',
    call_start: '派发 Agent 调用',
    driver_event: 'Agent 执行日志',
    call_end: 'Agent 完成返回',
    span_snapshot: '代码快照对比',
    span_eval: '宿主机裁判验收',
    span_review: '独立评审复核',
    span_decision: '主干裁决',
    flow_end: '流程结束',
  };
  return map[evName] ?? evName;
}

function buildSmoothCurvePath(coords) {
  if (coords.length === 0) return '';
  if (coords.length === 1) return `M ${coords[0].x.toFixed(1)} ${coords[0].y.toFixed(1)}`;
  const segs = [`M ${coords[0].x.toFixed(1)} ${coords[0].y.toFixed(1)}`];
  for (let i = 0; i < coords.length - 1; i += 1) {
    const p0 = coords[i];
    const p1 = coords[i + 1];
    const midX = ((p0.x + p1.x) / 2).toFixed(1);
    segs.push(
      `C ${midX} ${p0.y.toFixed(1)}, ${midX} ${p1.y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`
    );
  }
  return segs.join(' ');
}

function buildCompactMetricSvg(spans, metricName) {
  const pts = spans.filter((s) => typeof s.metricValue === 'number' && Number.isFinite(s.metricValue));
  if (pts.length === 0) return '';
  const width = Math.min(760, Math.max(440, pts.length * 124 + 90));
  const height = 104;
  const padL = 44;
  const padR = 24;
  const padT = 22;
  const padB = 24;
  const vals = pts.map((p) => p.metricValue);
  let minV = Math.min(...vals);
  let maxV = Math.max(...vals);
  if (minV === maxV) {
    minV -= 1;
    maxV += 1;
  }
  const xOf = (i) =>
    pts.length === 1 ? (padL + width - padR) / 2 : padL + (i / (pts.length - 1)) * (width - padL - padR);
  const yOf = (v) => padT + ((maxV - v) / (maxV - minV)) * (height - padT - padB);

  const coords = pts.map((p, i) => ({ x: xOf(i), y: yOf(p.metricValue), sp: p }));
  const curveD = buildSmoothCurvePath(coords);
  const baseY = height - padB;
  const areaD =
    coords.length > 1
      ? `${curveD} L ${coords[coords.length - 1].x.toFixed(1)} ${baseY} L ${coords[0].x.toFixed(1)} ${baseY} Z`
      : '';

  const ticks = [
    { v: maxV, y: yOf(maxV) },
    { v: minV, y: yOf(minV) },
  ]
    .map(
      (t) =>
        `<line x1="${padL}" y1="${t.y.toFixed(1)}" x2="${width - padR}" y2="${t.y.toFixed(1)}" stroke="var(--line-soft)" /><text x="${padL - 8}" y="${(t.y + 3.5).toFixed(1)}" text-anchor="end" font-size="11" font-family="monospace" fill="var(--fg-muted)">${t.v}</text>`
    )
    .join('');

  const dots = coords
    .map(({ x, y, sp }) => {
      const cx = x.toFixed(1);
      const cy = y.toFixed(1);
      const col = taintMeta(sp.taintRole).color;
      return `
        <g class="metric-pt" data-jump-span="${esc(sp.spanId)}">
          <circle class="m-pt-core" cx="${cx}" cy="${cy}" r="3.8" fill="${col}" stroke="var(--bg)" stroke-width="1.8" />
          <text x="${cx}" y="${(y - 9).toFixed(1)}" text-anchor="middle" font-size="11.5" font-weight="600" font-family="monospace" fill="var(--fg)">${sp.metricValue}</text>
          <text x="${cx}" y="${height - 5}" text-anchor="middle" font-size="11" font-family="monospace" fill="var(--fg-muted)">#${sp.stepIndex}</text>
          <circle cx="${cx}" cy="${cy}" r="14" fill="transparent" />
        </g>
      `;
    })
    .join('');

  return `
    <div class="sec-head">
      <span class="sec-title">指标走势 · ${esc(metricName ?? 'metric')}</span>
      <span class="sec-hint">点击节点在右侧打开步骤详情</span>
    </div>
    <div class="metric-wrap">
      <svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" style="max-width:100%;height:auto;display:block;margin:0 auto;" role="img" aria-label="指标趋势">
        <defs>
          <linearGradient id="metric-fade" x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stop-color="var(--accent)" stop-opacity="0.1" />
            <stop offset="100%" stop-color="var(--accent)" stop-opacity="0" />
          </linearGradient>
        </defs>
        ${ticks}
        ${areaD ? `<path d="${areaD}" fill="url(#metric-fade)" />` : ''}
        <path d="${curveD}" fill="none" stroke="var(--accent)" stroke-width="1.65" stroke-linecap="round" />
        ${dots}
      </svg>
    </div>
  `;
}

function renderAllStepsTimeline(spans, metricName) {
  if (spans.length === 0) {
    return '<div class="muted" style="font-size:12px;">尚无步骤执行记录。</div>';
  }

  const rows = spans
    .map((sp) => {
      const tm = taintMeta(sp.taintRole);
      const isActive = sp.spanId === state.drawerSpanId;
      const originLabel = sp.isResumedStep
        ? '· 原地续跑'
        : sp.isRecoveryStep
          ? `· 纠偏(${sp.recoveryReason ?? 'watchdog'})`
          : '';
      const metricTag =
        sp.metricValue != null ? ` · ${metricName ? `${metricName} ` : ''}${sp.metricValue}` : '';
      const verdictShort = `${verdictLabel(sp.verdictClass)}${metricTag}`;
      const rawBrief = stripMarkdownToPlain(sp.summary || sp.taintReason || verdictShort);
      const briefLine = truncateText(rawBrief, 88);
      const agentBadge = sp.agentName
        ? `<span class="step-agent-tag">${esc(sp.agentName)}</span>`
        : '';

      return `
        <button id="step-${esc(sp.spanId)}" type="button" class="step-row ${isActive ? 'is-active' : ''}" data-open-step="${esc(sp.spanId)}">
          <div class="step-sum-left">
            <span class="step-id">#${sp.stepIndex}</span>
            <span class="step-role tone-${tm.dot}"><span class="dot ${tm.dot}"></span>${esc(tm.label)}</span>
            ${agentBadge}
            ${originLabel ? `<span class="step-origin">${esc(originLabel)}</span>` : ''}
            <span class="step-brief">${esc(briefLine)}</span>
          </div>
          <div class="step-sum-right">
            <span class="step-stat">${esc(verdictShort)} · ${esc(formatDuration(sp.durationMs))}</span>
            <span class="step-open-hint">详情 →</span>
          </div>
        </button>
      `;
    })
    .join('');

  return `<div class="step-list">${rows}</div>`;
}

function resolveFirstRoundInput(run, creation, spans, activeStep) {
  const fromCreation = creation?.firstRoundInput ?? null;
  const firstSpan = spans?.[0] ?? null;
  const dispatchPrompt = String(
    fromCreation?.dispatchPrompt ??
      firstSpan?.dispatchPrompt ??
      activeStep?.dispatchPrompt ??
      ''
  ).trim();
  const fullSpec = resolveFullTaskSpec(run, spans);
  const flowId =
    fromCreation?.flowId ??
    firstSpan?.flowId ??
    activeStep?.flowId ??
    creation?.flowIds?.[0] ??
    null;
  const agentName =
    fromCreation?.agentName ?? firstSpan?.agentName ?? activeStep?.agentName ?? null;
  const profileName =
    fromCreation?.profileName ?? firstSpan?.profileName ?? activeStep?.profileName ?? null;
  const model = fromCreation?.model ?? firstSpan?.model ?? activeStep?.model ?? null;
  const startedAt = fromCreation?.ts ?? creation?.startedAt ?? run?.startedAt ?? null;
  const dispatchTitle =
    fromCreation?.title ?? firstSpan?.dispatchTitle ?? activeStep?.dispatchTitle ?? run?.title ?? '';

  return {
    dispatchPrompt,
    dispatchTitle,
    goal: fullSpec.goal,
    guardrails: fullSpec.guardrails,
    flowId,
    agentName,
    profileName,
    model,
    startedAt,
  };
}

function renderRootDrawer() {
  const run = state.detail?.run;
  const creation = state.detail?.creation ?? null;
  const spans = state.detail?.spans ?? [];
  const activeStep = state.detail?.activeStep ?? null;
  if (!run) {
    slots.drawerBackdrop.classList.remove('open');
    slots.stepDrawer.classList.remove('open');
    return;
  }

  slots.drawerBackdrop.classList.add('open');
  slots.stepDrawer.classList.add('open');

  const firstSpan = spans[0] ?? null;
  const canCtx = Boolean(state.hostCapabilities?.updateModelContext);
  const firstInput = resolveFirstRoundInput(run, creation, spans, activeStep);
  const leadName = run.leadAgent?.agentName || '主流程';
  const hasPlanTab = Boolean(
    run.leadPlanSummary ||
      (Array.isArray(run.evalDimensions) && run.evalDimensions.length > 0) ||
      (Array.isArray(run.roster) && run.roster.length > 0)
  );
  const activeTab = hasPlanTab && state.rootDrawerTab === 'plan' ? 'plan' : 'input';
  const strat = creation?.strategy ?? {};

  let bodyHtml = '';
  if (activeTab === 'input') {
    const cleanPrompt = firstInput.dispatchPrompt;
    const cleanGoal = firstInput.goal;
    const showDistinctGoal =
      Boolean(cleanGoal) &&
      Boolean(cleanPrompt) &&
      !cleanPrompt.includes(cleanGoal.slice(0, Math.min(80, cleanGoal.length)));

    const metaBits = [
      firstInput.flowId ? `首轮阶段：${esc(firstInput.flowId)}` : null,
      firstInput.agentName ? `派发给：${esc(firstInput.agentName)}` : null,
      firstInput.profileName
        ? `执行配置：${esc(firstInput.profileName)}${firstInput.model ? ` / ${esc(firstInput.model)}` : ''}`
        : null,
      `初始代码树：${esc(shortSha(run.initialTreeSha))}`,
    ].filter(Boolean);

    let promptSectionHtml = '';
    if (cleanPrompt) {
      promptSectionHtml = renderRichMarkdown(cleanPrompt, { stripLeadingTitle: true });
    } else if (cleanGoal || firstInput.guardrails) {
      promptSectionHtml = `
        ${cleanGoal ? renderRichMarkdown(cleanGoal) : ''}
        ${
          firstInput.guardrails
            ? `<div class="root-plan-block" style="margin-top:14px;"><div class="root-section-label">护栏与执行规则</div>${renderRichMarkdown(firstInput.guardrails)}</div>`
            : ''
        }
      `;
    } else {
      promptSectionHtml = '<p class="step-verdict-line muted">暂无首轮派发输入原文记录。</p>';
    }

    bodyHtml = `
      <div class="step-panel-meta">${metaBits.map((b) => `<span>${b}</span>`).join('<span>·</span>')}</div>
      ${
        showDistinctGoal
          ? `
            <div class="root-goal-banner">
              <div class="root-section-label">任务总目标</div>
              ${renderRichMarkdown(cleanGoal)}
            </div>
          `
          : ''
      }
      ${promptSectionHtml}
    `;
  } else {
    const roster = Array.isArray(run.roster) ? run.roster : [];
    const dims = Array.isArray(run.evalDimensions) ? run.evalDimensions : [];
    const rosterHtml =
      roster.length > 0
        ? `
          <div class="root-plan-block">
            <div class="root-section-label">角色花名册（${roster.length}）</div>
            <div class="roster-inline">
              ${roster
                .map((ag) => {
                  const am = actorMeta(ag.agentRole);
                  return `<span class="roster-chip"><span class="dot ${am.dot}"></span><strong>${esc(ag.agentName)}</strong> <span class="muted">(${esc(am.label)}${ag.specialty ? ` · ${esc(ag.specialty)}` : ''})</span></span>`;
                })
                .join('')}
            </div>
          </div>
        `
        : '';

    const dimsHtml =
      dims.length > 0
        ? `
          <div class="root-plan-block">
            <div class="root-section-label">动态验收契约（${dims.length} 维）</div>
            <div class="dim-audit-list" style="margin:0;">
              ${dims
                .map((d) => {
                  const km = dimKindMeta(d.kind);
                  const blocking = d.blocking !== undefined ? d.blocking : d.kind !== 'llm_judge';
                  const specText =
                    d.rubric ||
                    (d.command
                      ? `${d.command}${Array.isArray(d.args) && d.args.length ? ` ${d.args.join(' ')}` : ''}`
                      : d.description || '');
                  return `
                    <div class="dim-audit-item">
                      <div class="dim-audit-head">
                        <span class="dim-audit-title">
                          <strong>${esc(d.name || d.id)}</strong>
                          <span class="dim-kind-tag ${km.cls}">${esc(km.label)}</span>
                          <span class="dim-block-tag">${blocking ? '必过' : '警示'}</span>
                        </span>
                      </div>
                      ${specText ? `<div class="dim-audit-detail">${esc(specText)}</div>` : ''}
                    </div>
                  `;
                })
                .join('')}
            </div>
          </div>
        `
        : '';

    bodyHtml = `
      ${
        run.leadPlanSummary
          ? `
            <div class="root-plan-block">
              <div class="root-section-label">主 Agent 规划摘要</div>
              ${renderRichMarkdown(run.leadPlanSummary)}
            </div>
          `
          : ''
      }
      ${rosterHtml}
      ${dimsHtml}
    `;
  }

  slots.stepDrawer.innerHTML = `
    <div class="drawer-top">
      <div class="drawer-head-row">
        <div class="drawer-title-group">
          <span class="drawer-step-num">${esc(leadName)}</span>
          <span class="drawer-role tone-accent"><span class="dot accent"></span>首轮派发输入</span>
          <span class="muted mono" style="font-size:12px;">${esc(shortSha(run.initialTreeSha))}</span>
        </div>
        <div class="drawer-actions">
          <button class="drawer-nav-btn" disabled title="已是起点">‹ 上步</button>
          <button class="drawer-nav-btn" data-drawer-goto="${firstSpan ? esc(firstSpan.spanId) : ''}" ${firstSpan ? '' : 'disabled'} title="查看 Step #1 (→)">Step #1 ›</button>
          <button id="btn-close-drawer" class="drawer-close" aria-label="关闭">✕</button>
        </div>
      </div>
      <div class="drawer-meta">
        <div class="drawer-meta-items">
          <span>仓库 <strong style="color:var(--fg);font-weight:500;">${esc(repoBaseName(run.cwd))}</strong></span>
          <span>·</span>
          <span>策略 ${esc(strategyLabel(run.strategyMode, strat.windowSize))}</span>
          <span>·</span>
          <span class="mono">启动于 ${esc(shortTime(firstInput.startedAt))}</span>
        </div>
        ${canCtx ? `<button class="text-link cta btn-attach-root">发给对话排查 →</button>` : ''}
      </div>
      <div class="drawer-tabs" role="tablist">
        <button class="drawer-tab ${activeTab === 'input' ? 'active' : ''}" role="tab" aria-selected="${activeTab === 'input'}" data-root-tab="input">
          <span class="dot accent"></span>
          <span>完整首轮输入</span>
        </button>
        ${
          hasPlanTab
            ? `
              <button class="drawer-tab ${activeTab === 'plan' ? 'active' : ''}" role="tab" aria-selected="${activeTab === 'plan'}" data-root-tab="plan">
                <span class="dot hold"></span>
                <span>规划与验收契约</span>
              </button>
            `
            : ''
        }
      </div>
    </div>
    <div class="drawer-body">${bodyHtml}</div>
  `;
}

function renderStepDrawer() {
  if (!slots.stepDrawer || !slots.drawerBackdrop) return;
  if (state.drawerSpanId === ROOT_NODE_ID) {
    renderRootDrawer();
    return;
  }

  const spans = state.detail?.spans ?? [];
  const metricName = state.detail?.run?.metricName ?? null;
  const idx = state.drawerSpanId ? spans.findIndex((s) => s.spanId === state.drawerSpanId) : -1;
  const isOpen = idx >= 0;

  slots.drawerBackdrop.classList.toggle('open', isOpen);
  slots.stepDrawer.classList.toggle('open', isOpen);
  if (!isOpen) return;

  const sp = spans[idx];
  const prevTargetId = idx > 0 ? spans[idx - 1].spanId : ROOT_NODE_ID;
  const prevLabel = idx > 0 ? '‹ 上步' : '‹ 首轮输入';
  const nextSpan = idx < spans.length - 1 ? spans[idx + 1] : null;
  const tm = taintMeta(sp.taintRole);
  const canCtx = Boolean(state.hostCapabilities?.updateModelContext);
  const stepIndexBySpanId = new Map(spans.map((s) => [s.spanId, s.stepIndex]));
  const parentLabel = sp.parentSpanId
    ? stepIndexBySpanId.has(sp.parentSpanId)
      ? `Step #${stepIndexBySpanId.get(sp.parentSpanId)}`
      : sp.parentSpanId
    : '初始代码树';

  const metricTag =
    sp.metricValue != null ? ` · ${metricName ? `${metricName} ` : ''}${sp.metricValue}` : '';
  const verdictShort = `${verdictLabel(sp.verdictClass)}${metricTag}`;
  const agentRaw = String(sp.agentOutput ?? '').trim();
  const promptRaw = String(sp.dispatchPrompt ?? sp.dispatchGoal ?? '').trim();
  const promptHint = sp.resumeGuidance
    ? '含续跑指令'
    : sp.priorFeedbackInjected
      ? '含上步反馈'
      : '';
  const treeInfo =
    sp.treeChanged === false
      ? '代码无变动'
      : `代码树 ${shortSha(sp.preTreeSha)} → ${shortSha(sp.postTreeSha)}`;

  const activeTab = state.drawerTab || 'output';
  let bodyHtml = '';
  if (activeTab === 'dispatch') {
    bodyHtml = `
      <div class="step-panel-meta">
        <span>执行阶段：${esc(sp.flowId)}</span>
        <span>·</span>
        <span>代码基线：基于 ${esc(parentLabel)}</span>
      </div>
      ${
        sp.resumeGuidance
          ? `<div class="step-feedback-note"><div class="step-feedback-label">续跑人工指令</div>${renderRichMarkdown(sp.resumeGuidance)}</div>`
          : ''
      }
      ${
        sp.priorFeedbackInjected
          ? `<div class="step-feedback-note"><div class="step-feedback-label">带入上一步客观反馈</div>${renderRichMarkdown(sp.priorFeedbackInjected)}</div>`
          : ''
      }
      ${
        promptRaw
          ? renderRichMarkdown(promptRaw, { stripLeadingTitle: true })
          : '<p class="step-verdict-line muted">本步无派发指令记录。</p>'
      }
    `;
  } else if (activeTab === 'output') {
    bodyHtml = agentRaw
      ? renderRichMarkdown(agentRaw)
      : '<p class="step-verdict-line muted">本步无子 Agent 文本产出（可能因编译或环境错误提前返回）。</p>';
  } else {
    bodyHtml = renderVerifierPanel(sp, verdictShort);
  }

  slots.stepDrawer.innerHTML = `
    <div class="drawer-top">
      <div class="drawer-head-row">
        <div class="drawer-title-group">
          <span class="drawer-step-num">Step #${sp.stepIndex}</span>
          <span class="drawer-role tone-${tm.dot}"><span class="dot ${tm.dot}"></span>${esc(tm.label)}</span>
          <span class="muted" style="font-size:12px;">${esc(verdictShort)}</span>
        </div>
        <div class="drawer-actions">
          <button class="drawer-nav-btn" data-drawer-goto="${esc(prevTargetId)}" title="上一步 (←)">${esc(prevLabel)}</button>
          <button class="drawer-nav-btn" data-drawer-goto="${nextSpan ? esc(nextSpan.spanId) : ''}" ${nextSpan ? '' : 'disabled'} title="下一步 (→)">下步 ›</button>
          <button id="btn-close-drawer" class="drawer-close" aria-label="关闭">✕</button>
        </div>
      </div>
      <div class="drawer-meta">
        <div class="drawer-meta-items">
          ${sp.agentName ? `<span>执行者：<strong style="color:var(--fg);font-weight:600;">${esc(sp.agentName)}</strong>${sp.assignedBy ? `（由 ${esc(sp.assignedBy)} 派发）` : ''}</span><span>·</span>` : ''}
          <span>${esc(sp.taintReason)}</span>
          <span>·</span>
          <span class="mono">${esc(sp.profileName)} / ${esc(sp.model ?? '—')}</span>
          <span>·</span>
          <span class="mono">${esc(formatDuration(sp.durationMs))} · ${esc(formatTokens(sp.totalTokens))} tok</span>
          <span>·</span>
          <span class="mono">${esc(treeInfo)}</span>
        </div>
        ${canCtx ? `<button class="text-link cta btn-attach-step" data-span-id="${esc(sp.spanId)}">发给对话排查 →</button>` : ''}
      </div>
      <div class="drawer-tabs" role="tablist">
        <button class="drawer-tab ${activeTab === 'dispatch' ? 'active' : ''}" role="tab" aria-selected="${activeTab === 'dispatch'}" data-drawer-tab="dispatch">
          <span class="dot accent"></span>
          <span>派发指令</span>
          ${promptHint ? `<span class="drawer-tab-note">· ${esc(promptHint)}</span>` : ''}
        </button>
        <button class="drawer-tab ${activeTab === 'output' ? 'active' : ''}" role="tab" aria-selected="${activeTab === 'output'}" data-drawer-tab="output">
          <span class="dot purple"></span>
          <span>执行产出</span>
          ${!agentRaw ? '<span class="drawer-tab-note">· 无</span>' : ''}
        </button>
        <button class="drawer-tab ${activeTab === 'verifier' ? 'active' : ''}" role="tab" aria-selected="${activeTab === 'verifier'}" data-drawer-tab="verifier">
          <span class="dot ${tm.dot}"></span>
          <span>裁判验收</span>
          <span class="drawer-tab-note">· ${esc(verdictLabel(sp.verdictClass))}</span>
        </button>
      </div>
    </div>
    <div class="drawer-body">${bodyHtml}</div>
  `;
}

function openRootDrawer(preferredTab = null) {
  if (!state.detail?.run) return;
  state.focusedSpanId = ROOT_NODE_ID;
  state.drawerSpanId = ROOT_NODE_ID;
  if (preferredTab) {
    state.rootDrawerTab = preferredTab;
  } else {
    state.rootDrawerTab = 'input';
  }
  if (dagController) {
    dagController.setSelected(ROOT_NODE_ID);
  }
  syncStepListActiveRow();
  renderStepDrawer();
}

function openStepDrawer(spanId, preferredTab = null) {
  if (spanId === ROOT_NODE_ID) {
    openRootDrawer();
    return;
  }
  const spans = state.detail?.spans ?? [];
  const sp = spans.find((s) => s.spanId === spanId);
  if (!sp) return;
  state.focusedSpanId = spanId;
  state.drawerSpanId = spanId;
  if (preferredTab) {
    state.drawerTab = preferredTab;
  } else if (!state.drawerTab) {
    state.drawerTab = String(sp.agentOutput ?? '').trim() ? 'output' : 'verifier';
  }
  if (dagController) {
    dagController.setSelected(spanId);
  }
  syncStepListActiveRow();
  renderStepDrawer();
}

function closeStepDrawer() {
  if (!state.drawerSpanId) return;
  state.drawerSpanId = null;
  state.focusedSpanId = null;
  if (dagController) {
    dagController.setSelected(null);
  }
  syncStepListActiveRow();
  renderStepDrawer();
}

function syncStepListActiveRow() {
  if (!slots.steps) return;
  slots.steps.querySelectorAll('button.step-row').forEach((el) => {
    el.classList.toggle('is-active', el.getAttribute('data-open-step') === state.drawerSpanId);
  });
}

function summarizeEventBrief(ev) {
  const p = ev.payload ?? {};
  if (ev.event === 'flow_start') {
    return `策略 ${strategyLabel(p.strategy?.mode, p.strategy?.windowSize)} · 阶段 ${(p.flowIds ?? []).join(',')} · 初始树 ${shortSha(p.initialTreeSha)}`;
  }
  if (ev.event === 'flow_resume') {
    return `从 Step #${p.resumedFromStep ?? 0} 原地续跑 · 基线 ${shortSha(p.bestTreeSha)}${p.workspaceModifiedExternally ? '（保留外部手改）' : ''}${p.resetToBest ? '（已复位至最优树）' : ''}`;
  }
  if (ev.event === 'watchdog_recovery') {
    return `第 ${p.attempt ?? 1}/${p.maxAttempts ?? 1} 次同 Run 纠偏 (${stopReasonText(p.stopReason) || p.stopReason || 'watchdog'}) · ${p.fromProfile ?? '—'} → ${p.toProfile ?? '—'}`;
  }
  if (ev.event === 'call_start') {
    return `派发 Step #${p.metadata?.stepIndex ?? p.attempt ?? '?'} → ${p.profileName ?? '—'}`;
  }
  if (ev.event === 'call_end') {
    const out = stripMarkdownToPlain(p.data?.outputText ?? '');
    return out ? truncateText(out, 110) : `完成 (${p.data?.model ?? '—'})`;
  }
  if (ev.event === 'span_snapshot') {
    return `${shortSha(p.preTreeSha)} → ${shortSha(p.postTreeSha)}`;
  }
  if (ev.event === 'span_eval') {
    return `${verdictLabel(p.verdictClass)}${p.metricValue != null ? ` (${p.metricValue})` : ''} · ${truncateText(stripMarkdownToPlain(p.summary ?? ''), 96)}`;
  }
  if (ev.event === 'span_decision') {
    return `裁决 ${p.branchOutcome}${p.bestMetric != null ? ` · 最优 ${p.bestMetric}` : ''}`;
  }
  if (ev.event === 'flow_end') {
    const why = stopReasonText(p.stopReason);
    return `状态 ${p.status ?? '—'}${why ? ` · ${why}` : ''}`;
  }
  return p.text ? truncateText(stripMarkdownToPlain(p.text), 110) : '';
}

function captureOpenDetails(container) {
  const keys = new Set();
  if (!container) return keys;
  container.querySelectorAll('details[open][data-detail-key]').forEach((el) => {
    const key = el.getAttribute('data-detail-key');
    if (key) keys.add(key);
  });
  return keys;
}

function restoreOpenDetails(container, keys) {
  if (!container || keys.size === 0) return;
  container.querySelectorAll('details[data-detail-key]').forEach((el) => {
    const key = el.getAttribute('data-detail-key');
    if (key && keys.has(key)) el.open = true;
  });
}

function patchNoticeSlot() {
  if (!slots.notice) return;
  const sig = `${state.error ?? ''}::${state.toast ?? ''}`;
  if (sig === slotSigs.notice) return;
  slotSigs.notice = sig;
  slots.notice.innerHTML = `${state.error ? `<div class="notice err">${esc(state.error)}</div>` : ''}${state.toast ? `<div class="notice info">${esc(state.toast)}</div>` : ''}`;
}

function syncDropdownVisualState() {
  if (!slots.topbar) return;
  const trigger = slots.topbar.querySelector('#dd-trigger');
  const menu = slots.topbar.querySelector('#dd-menu');
  if (trigger) trigger.setAttribute('aria-expanded', String(state.dropdownOpen));
  if (menu) menu.classList.toggle('open', state.dropdownOpen);
}

function setToast(msg) {
  state.toast = msg;
  patchNoticeSlot();
  if (msg) {
    setTimeout(() => {
      if (state.toast === msg) {
        state.toast = '';
        patchNoticeSlot();
      }
    }, 3200);
  }
}

async function silentSync({ forceRender = false, targetRunId: requestedRunId = null } = {}) {
  const epoch = ++syncEpoch;
  try {
    const ovRes = await app.callServerTool({
      name: 'get_overview',
      arguments: { limit: 20, status: 'all' },
    });
    if (epoch !== syncEpoch) return;

    const ovSc = ovRes?.structuredContent;
    if (!ovSc || ovSc.code !== 20000 || !ovSc.overview) {
      if (!state.overview || requestedRunId) {
        state.error = ovSc?.message ?? '读取账本失败';
        state.loading = false;
        render();
      }
      return;
    }

    const nextOverview = ovSc.overview;
    const runs = nextOverview.runs ?? [];

    const newlyStarted = !requestedRunId
      ? runs.find((r) => r.status === 'running' && !state.knownRunIds.has(r.runId))
      : null;
    for (const r of runs) state.knownRunIds.add(r.runId);

    let targetRunId = requestedRunId ?? state.selectedRunId;
    if (newlyStarted) {
      targetRunId = newlyStarted.runId;
    } else if (!targetRunId || !runs.some((r) => r.runId === targetRunId)) {
      targetRunId = runs[0]?.runId ?? null;
    }

    const isSwitchingRun =
      targetRunId !== state.selectedRunId ||
      !state.detail ||
      state.detail.run?.runId !== targetRunId;
    const targetOvRun = targetRunId ? runs.find((r) => r.runId === targetRunId) ?? null : null;
    const prevRun = state.detail?.run ?? null;
    const runMetaChanged =
      !prevRun ||
      prevRun.status !== targetOvRun?.status ||
      prevRun.totalSteps !== targetOvRun?.totalSteps ||
      prevRun.bestMetric !== targetOvRun?.bestMetric;
    const isTargetRunning = targetOvRun?.status === 'running';

    let nextDetail = state.detail;
    let nextEvents = state.events;
    let nextLastSeq = state.lastSeq;
    let nextHasMore = state.hasMoreEvents;

    if (targetRunId) {
      if (isSwitchingRun || isTargetRunning || runMetaChanged || forceRender) {
        const detRes = await app.callServerTool({
          name: 'get_run_detail',
          arguments: { runId: targetRunId, eventLimit: 80 },
        });
        if (epoch !== syncEpoch) return;

        const detSc = detRes?.structuredContent;
        if (detSc?.code === 20000 && detSc.detail) {
          nextDetail = detSc.detail;
          if (isSwitchingRun || state.events.length === 0) {
            nextEvents = detSc.detail.eventsPage?.events ?? [];
            nextLastSeq = detSc.detail.eventsPage?.lastSeq ?? 0;
            nextHasMore = Boolean(detSc.detail.eventsPage?.hasMore);
          } else if (isTargetRunning || runMetaChanged) {
            const evRes = await app.callServerTool({
              name: 'get_run_events',
              arguments: { runId: targetRunId, afterSeq: state.lastSeq, limit: 80, eventType: 'all' },
            });
            if (epoch !== syncEpoch) return;
            const evSc = evRes?.structuredContent;
            if (evSc?.code === 20000 && evSc.eventsPage && evSc.eventsPage.events.length > 0) {
              const seen = new Set(nextEvents.map((e) => e.seq));
              const merged = [...nextEvents];
              for (const ev of evSc.eventsPage.events) {
                if (!seen.has(ev.seq)) merged.push(ev);
              }
              nextEvents = merged;
              nextLastSeq = evSc.eventsPage.lastSeq ?? nextLastSeq;
              nextHasMore = Boolean(evSc.eventsPage.hasMore);
            }
          }
        } else if (requestedRunId) {
          state.error = detSc?.message ?? `无法加载任务 ${targetRunId}`;
          patchNoticeSlot();
          return;
        }
      }
    } else {
      nextDetail = null;
      nextEvents = [];
      nextLastSeq = 0;
      nextHasMore = false;
    }

    if (epoch !== syncEpoch) return;

    const nextSig = computeSignature(nextOverview, nextDetail, nextEvents.length, nextLastSeq);
    const changed = forceRender || isSwitchingRun || nextSig !== state.lastDataSignature || state.loading;

    if (isSwitchingRun) {
      state.focusedSpanId = null;
      state.actorFilter = 'all';
      state.rootDrawerTab = 'input';
      closeStepDrawer();
    }
    state.overview = nextOverview;
    state.selectedRunId = targetRunId;
    state.detail = nextDetail;
    state.events = nextEvents;
    state.lastSeq = nextLastSeq;
    state.hasMoreEvents = nextHasMore;
    state.error = null;
    state.loading = false;
    state.lastDataSignature = nextSig;

    if (changed) {
      if (state.dropdownOpen) {
        pendingRenderAfterDropdown = true;
      } else {
        pendingRenderAfterDropdown = false;
        render();
      }
    }
  } catch (err) {
    if (epoch !== syncEpoch) return;
    if (!state.overview || requestedRunId) {
      state.error = err instanceof Error ? err.message : String(err);
      state.loading = false;
      render();
    }
  } finally {
    if (epoch === syncEpoch) {
      scheduleRealtimeSync();
    }
  }
}

function scheduleRealtimeSync() {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  const isActive = (state.overview?.activeRunningCount ?? 0) > 0;
  const delayMs = isActive ? 1000 : 3000;
  pollTimer = setTimeout(async () => {
    if (pollInFlight) return;
    pollInFlight = true;
    try {
      await silentSync({ forceRender: false });
    } finally {
      pollInFlight = false;
    }
  }, delayMs);
}

async function selectRun(runId) {
  state.dropdownOpen = false;
  syncDropdownVisualState();
  if (runId === state.selectedRunId) {
    return;
  }
  await silentSync({ forceRender: true, targetRunId: runId });
}

async function loadMoreEvents() {
  if (!state.selectedRunId) return;
  const reqRunId = state.selectedRunId;
  const reqEpoch = syncEpoch;
  try {
    const res = await app.callServerTool({
      name: 'get_run_events',
      arguments: {
        runId: reqRunId,
        afterSeq: state.lastSeq,
        limit: 80,
        eventType: 'all',
      },
    });
    if (reqRunId !== state.selectedRunId || reqEpoch !== syncEpoch) return;
    const sc = res?.structuredContent;
    if (sc?.code === 20000 && sc.eventsPage) {
      const seen = new Set(state.events.map((e) => e.seq));
      for (const ev of sc.eventsPage.events ?? []) {
        if (!seen.has(ev.seq)) state.events.push(ev);
      }
      state.lastSeq = sc.eventsPage.lastSeq ?? state.lastSeq;
      state.hasMoreEvents = Boolean(sc.eventsPage.hasMore);
      state.lastDataSignature = computeSignature(
        state.overview,
        state.detail,
        state.events.length,
        state.lastSeq
      );
      patchEventsSlot();
    }
  } catch (err) {
    if (reqRunId !== state.selectedRunId || reqEpoch !== syncEpoch) return;
    state.error = err instanceof Error ? err.message : String(err);
    patchNoticeSlot();
  }
}

async function attachRootToChat() {
  const run = state.detail?.run;
  if (!run) return;
  const firstInput = resolveFirstRoundInput(
    run,
    state.detail?.creation ?? null,
    state.detail?.spans ?? [],
    state.detail?.activeStep ?? null
  );
  const lines = [
    `[Ddo-Swarm Initial Dispatch]`,
    `Task: ${run.title} (${run.runId})`,
    `Lead: ${run.leadAgent?.agentName ?? '主流程'} · initialTreeSha=${shortSha(run.initialTreeSha)}`,
    firstInput.goal ? `Goal: ${firstInput.goal}` : null,
    firstInput.dispatchPrompt ? `First-Round Input:\n${firstInput.dispatchPrompt}` : null,
  ].filter(Boolean);
  try {
    await app.updateModelContext({
      content: [
        {
          type: 'text',
          text: lines.join('\n'),
          _meta: {
            'com.google.antigravity/ui': {
              label: `${run.title} · 首轮输入`,
              description: `${run.leadAgent?.agentName ?? '主流程'} 完整首轮派发输入`,
            },
          },
        },
      ],
    });
    setToast('已将主流程完整首轮输入附带到对话');
  } catch (err) {
    setToast(`附带失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function attachSpanToChat(spanId) {
  const run = state.detail?.run;
  const sp = (state.detail?.spans ?? []).find((s) => s.spanId === spanId);
  if (!run || !sp) return;
  const lines = [
    `[Ddo-Swarm Audit]`,
    `Task: ${run.title} (${run.runId})`,
    `Step #${sp.stepIndex}: ${sp.taintRole} — ${sp.taintReason}`,
    `Sub-Agent: ${sp.profileName} (${sp.model ?? '—'}) · callId=${sp.callId}`,
    `Agent Output: ${sp.agentOutput ?? '—'}`,
    `Verifier: ${sp.verdictClass} · metric=${sp.metricValue ?? '—'} · ${sp.summary ?? '—'}`,
  ];
  try {
    await app.updateModelContext({
      content: [
        {
          type: 'text',
          text: lines.join('\n'),
          _meta: {
            'com.google.antigravity/ui': {
              label: `${run.title} #${sp.stepIndex}`,
              description: `${taintMeta(sp.taintRole).label} · ${verdictLabel(sp.verdictClass)}`,
            },
          },
        },
      ],
    });
    setToast(`已将 Step #${sp.stepIndex} 附带到对话，直接发消息即可排查`);
  } catch (err) {
    setToast(`附带失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function requestNewRunInChat() {
  try {
    await app.sendMessage({
      role: 'user',
      content: [
        {
          type: 'text',
          text: '请使用 ddo-swarm skill 帮我在当前项目启动一次 Ddo-Swarm 自主运行。我只需说明任务目标，请你先只读勘察项目自动推导客观 eval 与默认配置并直接起跑，仅在需求有重大方向歧义或无法定义 eval 时再向我提问，不要询问底层策略参数。',
        },
      ],
    });
    setToast('已在对话中发起目标优先启动引导');
  } catch (err) {
    setToast(`无法发起对话引导：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function requestResumeRunInChat(run) {
  if (!run) return;
  try {
    await app.sendMessage({
      role: 'user',
      content: [
        {
          type: 'text',
          text: `请使用 ddo-swarm skill 诊断并原地续跑已有任务 ${run.title}（runId=${run.runId}，当前状态=${run.status}/${run.stopReason ?? '—'}，仓库=${run.cwd}）。请先用 get_run_detail 查清熔断/失败根因，修正问题后务必使用 \`ddo-swarm flow --resume ${run.runId}\` 在原 run 内继续派发执行，严禁新建同名 run。`,
        },
      ],
    });
    setToast(`已在对话中发起原 Run 续跑（${run.runId}）`);
  } catch (err) {
    setToast(`无法发起原 Run 续跑：${err instanceof Error ? err.message : String(err)}`);
  }
}

function mountShell() {
  const root = document.getElementById('root');
  if (!root || shellMounted) return;
  root.innerHTML = `
    <div id="slot-topbar"></div>
    <div id="slot-notice"></div>
    <div id="slot-empty"></div>
    <main id="slot-flow" class="flow" style="display:none;">
      <section id="slot-hero" class="section"></section>
      <section id="slot-dag-sec" class="section">
        <div class="sec-head">
          <span class="sec-title">Pipeline 因果染色 DAG</span>
          <div class="legend">
            <span class="legend-i"><span class="dot ok"></span>胜出主干</span>
            <span class="legend-i"><span class="dot warn"></span>原始根因</span>
            <span class="legend-i"><span class="dot propagated"></span>传导污染</span>
            <span class="legend-i"><span class="dot err"></span>作弊隔离</span>
            <span class="legend-i"><span class="dot hold"></span>窗口暂存</span>
            <span class="legend-i"><span class="dot accent"></span>执行/验收中</span>
          </div>
        </div>
        <div id="dag-subtitle" class="sec-hint">悬停节点高亮因果链路；点击起点节点查看完整首轮输入，点击步骤节点查看执行详情</div>
        <div id="dag-wrap" class="dag-wrap"></div>
      </section>
      <section id="slot-lattice" class="section"></section>
      <section id="slot-metric" class="section" style="display:none;"></section>
      <section id="slot-steps" class="section"></section>
      <section id="slot-config" class="section"></section>
      <section id="slot-events" class="section"></section>
    </main>
    <div id="slot-drawer-backdrop" class="drawer-backdrop"></div>
    <aside id="slot-step-drawer" class="step-drawer" role="dialog" aria-modal="true" aria-label="步骤执行明细"></aside>
  `;

  slots.topbar = document.getElementById('slot-topbar');
  slots.notice = document.getElementById('slot-notice');
  slots.empty = document.getElementById('slot-empty');
  slots.flow = document.getElementById('slot-flow');
  slots.hero = document.getElementById('slot-hero');
  slots.dagWrap = document.getElementById('dag-wrap');
  slots.dagSubtitle = document.getElementById('dag-subtitle');
  slots.lattice = document.getElementById('slot-lattice');
  slots.metric = document.getElementById('slot-metric');
  slots.steps = document.getElementById('slot-steps');
  slots.config = document.getElementById('slot-config');
  slots.events = document.getElementById('slot-events');
  slots.drawerBackdrop = document.getElementById('slot-drawer-backdrop');
  slots.stepDrawer = document.getElementById('slot-step-drawer');

  dagController = createDagController(slots.dagWrap, {
    onSelectSpan: (spanId) => jumpToSpan(spanId),
    onSelectRoot: () => openRootDrawer(),
  });

  slots.drawerBackdrop.addEventListener('click', () => {
    closeStepDrawer();
  });

  slots.stepDrawer.addEventListener('click', (ev) => {
    if (ev.target?.closest?.('#btn-close-drawer')) {
      closeStepDrawer();
      return;
    }
    const gotoBtn = ev.target?.closest?.('[data-drawer-goto]');
    if (gotoBtn) {
      const targetId = gotoBtn.getAttribute('data-drawer-goto');
      if (targetId === ROOT_NODE_ID) {
        openRootDrawer();
      } else if (targetId) {
        openStepDrawer(targetId, state.drawerTab);
      }
      return;
    }
    const rootTabBtn = ev.target?.closest?.('button.drawer-tab[data-root-tab]');
    if (rootTabBtn) {
      const nextTab = rootTabBtn.getAttribute('data-root-tab');
      if (nextTab && nextTab !== state.rootDrawerTab) {
        state.rootDrawerTab = nextTab;
        renderStepDrawer();
      }
      return;
    }
    const tabBtn = ev.target?.closest?.('button.drawer-tab[data-drawer-tab]');
    if (tabBtn) {
      const nextTab = tabBtn.getAttribute('data-drawer-tab');
      if (nextTab && nextTab !== state.drawerTab) {
        state.drawerTab = nextTab;
        renderStepDrawer();
      }
      return;
    }
    if (ev.target?.closest?.('button.btn-attach-root')) {
      attachRootToChat();
      return;
    }
    const attachBtn = ev.target?.closest?.('button.btn-attach-step');
    if (attachBtn) {
      const spanId = attachBtn.getAttribute('data-span-id');
      if (spanId) attachSpanToChat(spanId);
    }
  });

  slots.lattice.addEventListener('click', (ev) => {
    const btn = ev.target?.closest?.('[data-jump-span]');
    const spanId = btn?.getAttribute?.('data-jump-span');
    if (spanId) jumpToSpan(spanId);
  });

  slots.metric.addEventListener('click', (ev) => {
    const el = ev.target?.closest?.('[data-jump-span]');
    const spanId = el?.getAttribute?.('data-jump-span');
    if (spanId) jumpToSpan(spanId);
  });

  slots.steps.addEventListener('click', (ev) => {
    const row = ev.target?.closest?.('button.step-row[data-open-step]');
    const spanId = row?.getAttribute?.('data-open-step');
    if (spanId) openStepDrawer(spanId);
  });

  slots.events.addEventListener('click', (ev) => {
    const filterBtn = ev.target?.closest?.('button.actor-filter');
    if (filterBtn) {
      const actor = filterBtn.getAttribute('data-actor') || 'all';
      if (actor !== state.actorFilter) {
        state.actorFilter = actor;
        patchEventsSlot();
      }
      return;
    }
    const moreBtn = ev.target?.closest?.('#btn-more-events');
    if (moreBtn) {
      loadMoreEvents();
    }
  });

  slots.topbar.addEventListener('click', (ev) => {
    const trigger = ev.target?.closest?.('#dd-trigger');
    if (trigger) {
      ev.stopPropagation();
      state.dropdownOpen = !state.dropdownOpen;
      syncDropdownVisualState();
      return;
    }
    const ddItem = ev.target?.closest?.('button.dd-item');
    if (ddItem) {
      ev.stopPropagation();
      const nextId = ddItem.getAttribute('data-dd-run');
      if (nextId) selectRun(nextId);
      return;
    }
    if (ev.target?.closest?.('#btn-new-run')) {
      requestNewRunInChat();
      return;
    }
    if (ev.target?.closest?.('#btn-resume-run')) {
      const curRun = state.detail?.run ?? state.overview?.runs?.[0] ?? null;
      if (curRun) requestResumeRunInChat(curRun);
    }
  });

  shellMounted = true;
}

function patchTopbarSlot(runs, activeCount, canMsg, curRun, curSt) {
  const sig = `${activeCount}|${canMsg ? 1 : 0}|${state.selectedRunId ?? ''}|${curRun?.runId ?? ''}:${curRun?.status ?? ''}:${curRun?.stopReason ?? ''}|${runs.map((r) => `${r.runId}:${r.status}:${r.bestMetric ?? ''}:${r.title}`).join(',')}`;
  if (sig === slotSigs.topbar) {
    syncDropdownVisualState();
    return;
  }
  slotSigs.topbar = sig;

  const ddItemsHtml = runs
    .map((r) => {
      const st = statusMeta(r.status, r.stopReason);
      const isSel = r.runId === state.selectedRunId;
      const rightMeta = `${st.label}${r.bestMetric != null ? ` · ${r.bestMetric}` : ''}`;
      return `
        <button class="dd-item ${isSel ? 'selected' : ''}" data-dd-run="${esc(r.runId)}" role="option" aria-selected="${isSel}">
          <span class="dd-item-main">
            <span class="dot ${st.dot}"></span>
            <span class="dd-item-title">${esc(r.title)}</span>
          </span>
          <span class="dd-item-meta">${esc(rightMeta)}</span>
        </button>
      `;
    })
    .join('');

  slots.topbar.innerHTML = `
    <header class="topbar">
      <div class="topbar-left">
        <span class="brand">
          <svg class="brand-mark" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="8" cy="8" r="6.2" stroke="var(--accent)" stroke-opacity="0.45" stroke-width="1.2" />
            <circle cx="8" cy="8" r="2.6" fill="var(--accent)" />
          </svg>
          <span>Ddo-Swarm</span>
        </span>
        <span class="sep">/</span>
        ${
          curRun
            ? `
              <div class="dropdown">
                <button id="dd-trigger" class="dd-trigger" aria-haspopup="listbox" aria-expanded="${state.dropdownOpen}">
                  <span class="dd-label">
                    <span class="dot ${curSt.dot}"></span>
                    <span class="dd-title">${esc(curRun.title)}</span>
                  </span>
                  <svg class="dd-chevron" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M4 6l4 4 4-4" />
                  </svg>
                </button>
                <div id="dd-menu" class="dd-menu ${state.dropdownOpen ? 'open' : ''}" role="listbox">
                  ${ddItemsHtml}
                </div>
              </div>
            `
            : '<span class="muted" style="font-size:12px;">暂无任务</span>'
        }
      </div>
      <div class="topbar-right">
        <span class="live-indicator ${activeCount > 0 ? 'is-running' : ''}" title="自动静默同步运行进度，无需手动刷新">
          <span class="dot ${activeCount > 0 ? 'accent pulse' : 'ok pulse'}"></span>
          <span>${activeCount > 0 ? '执行中 · 自动同步' : '自动同步'}</span>
        </span>
        ${canMsg && curRun && (curRun.status === 'stopped' || curRun.status === 'failed') ? '<button id="btn-resume-run" class="ghost-btn cta" title="在当前任务基础上继续运行">▶ 续跑此任务</button>' : ''}
        ${canMsg ? '<button id="btn-new-run" class="ghost-btn cta">+ 新建任务</button>' : ''}
      </div>
    </header>
  `;
}

function patchEventsSlot() {
  if (!slots.events) return;
  const sig = `${state.selectedRunId ?? ''}|${state.actorFilter}|${state.events.length}|${state.lastSeq}|${state.hasMoreEvents ? 1 : 0}`;
  if (sig === slotSigs.events) return;
  slotSigs.events = sig;

  const openKeys = captureOpenDetails(slots.events);
  const roleFilters = [
    ['all', '全部'],
    ['lead', '主 Agent'],
    ['worker', '执行子 Agent'],
    ['reviewer', '独立评审'],
    ['verifier', '宿主机裁判'],
  ];
  const filteredEvents =
    state.actorFilter === 'all'
      ? state.events
      : state.events.filter((e) => e.actorRole === state.actorFilter);

  const eventRowsHtml =
    filteredEvents.length === 0
      ? '<div class="muted" style="padding:12px 4px;font-size:12px;">暂无符合条件的轨迹记录。</div>'
      : filteredEvents
          .map((ev) => {
            const am = actorMeta(ev.actorRole);
            const title = eventTitle(ev.event);
            const brief = summarizeEventBrief(ev);
            return `
              <details class="tl-item" data-detail-key="ev-${esc(ev.seq ?? 0)}">
                <summary>
                  <span class="tl-time-col">${esc(shortTime(ev.ts))} · #${String(ev.seq ?? 0).padStart(2, '0')}</span>
                  <span class="tl-actor-col"><span class="dot ${am.dot}"></span>${esc(am.label)}</span>
                  <span class="tl-main-col">
                    <span class="tl-title">${esc(title)} <span class="tl-code">${esc(ev.event)}</span></span>
                    ${brief ? `<span class="tl-desc">${esc(brief)}</span>` : ''}
                  </span>
                  <span class="tl-toggle">详情 ▸</span>
                </summary>
                ${renderReadablePayload(ev.payload)}
              </details>
            `;
          })
          .join('');

  slots.events.innerHTML = `
    <div class="sec-head">
      <span class="sec-title">执行轨迹与事件流（${filteredEvents.length}/${state.events.length}）</span>
      <div class="filter-strip">
        ${roleFilters
          .map(
            ([v, lbl]) =>
              `<button class="ghost-btn actor-filter ${state.actorFilter === v ? 'active' : ''}" data-actor="${v}">${lbl}</button>`
          )
          .join('')}
      </div>
    </div>
    <div class="timeline-box">${eventRowsHtml}</div>
    ${state.hasMoreEvents ? '<div><button id="btn-more-events" class="ghost-btn cta">加载更多轨迹事件</button></div>' : ''}
  `;
  restoreOpenDetails(slots.events, openKeys);
}

function render() {
  mountShell();
  patchNoticeSlot();

  if (state.loading && !state.overview) {
    if (slotSigs.mode !== 'loading') {
      slotSigs.mode = 'loading';
      slots.topbar.innerHTML = '';
      slotSigs.topbar = '';
      slots.flow.style.display = 'none';
      slots.empty.style.display = '';
      slots.empty.innerHTML = '<div class="empty muted">正在连接 Ddo-Swarm…</div>';
    }
    return;
  }

  const ov = state.overview;
  const runs = ov?.runs ?? [];
  const activeCount = ov?.activeRunningCount ?? 0;
  const canMsg = Boolean(state.hostCapabilities?.message);
  const curRun = state.detail?.run ?? runs[0] ?? null;
  const curCreation = state.detail?.creation ?? null;
  const curSpans = state.detail?.spans ?? [];
  const curActiveStep = state.detail?.activeStep ?? null;
  const curSt = curRun ? statusMeta(curRun.status, curRun.stopReason) : null;
  const cfg = ov?.configSummary;

  patchTopbarSlot(runs, activeCount, canMsg, curRun, curSt);

  if (!ov || !ov.hasLedger || !curRun) {
    if (slotSigs.mode !== 'empty') {
      slotSigs.mode = 'empty';
      slots.flow.style.display = 'none';
      slots.empty.style.display = '';
      slots.empty.innerHTML = `
        <div class="empty">
          <strong>暂无运行记录</strong>
          <div class="muted" style="font-size:12px;">启动任意任务后页面会自动实时出现轨迹，无需刷新：</div>
          <pre>node bin/ddo-swarm.js flow --spec ./task.flow.json --strategy ratchet --json</pre>
        </div>
      `;
    }
    return;
  }

  if (slotSigs.mode !== 'ready') {
    slotSigs.mode = 'ready';
    slots.empty.style.display = 'none';
    slots.empty.innerHTML = '';
    slots.flow.style.display = '';
  }

  const strat = curCreation?.strategy ?? {};
  const invs = curCreation?.invocations ?? [];
  const profiles = cfg?.profiles ?? [];

  // 1. Clean Editorial Hero (Concise brief only — click DAG root node for complete first-round input)
  const fullSpec = resolveFullTaskSpec(curRun, curSpans);
  const heroBriefSource = fullSpec.goal || curRun.leadPlanSummary || '';
  const heroSig = `${curRun.runId}|${curRun.title}|${heroBriefSource}|${curRun.status}|${curRun.stopReason ?? ''}|${curRun.metricName ?? ''}|${curRun.bestMetric ?? ''}|${curRun.keptCount}/${curRun.totalSteps}|${curRun.quarantineCount}|${curRun.totalDurationMs}|${curRun.totalTokens}|${curActiveStep?.phase ?? ''}`;
  if (heroSig !== slotSigs.hero) {
    slotSigs.hero = heroSig;
    const goalInfo = extractGoalPreview(heroBriefSource);
    const metricDisplay =
      curRun.bestMetric != null
        ? `<span class="hero-metric">当前最优 ${esc(curRun.metricName || '指标')} <strong>${esc(curRun.bestMetric)}</strong></span>`
        : '';

    slots.hero.innerHTML = `
      <div class="hero-head">
        <h1 class="hero-title">${esc(curRun.title)}</h1>
        <div class="hero-status-line">
          <span class="hero-state tone-${curSt.dot}">
            <span class="dot ${curSt.dot} ${curRun.status === 'running' ? 'pulse' : ''}"></span>
            <span>${esc(curSt.label)}${curActiveStep ? ` · #${curActiveStep.stepIndex} ${esc(curActiveStep.phaseLabel)}` : ''}</span>
          </span>
          ${metricDisplay}
        </div>
      </div>
      ${
        goalInfo.preview
          ? `
            <div class="hero-goal-block">
              <p class="hero-goal-summary">${esc(goalInfo.preview)}</p>
            </div>
          `
          : ''
      }
      <div class="hero-meta-line">
        <span class="hero-meta-item">仓库 <strong>${esc(repoBaseName(curRun.cwd))}</strong></span>
        <span class="hero-meta-item">策略 <strong>${esc(strategyLabel(curRun.strategyMode, strat.windowSize))}</strong></span>
        <span class="hero-meta-item">采纳 <strong>${curRun.keptCount}/${curRun.totalSteps} 步</strong>${curRun.quarantineCount ? ` · 拦截 ${curRun.quarantineCount}` : ''}</span>
        <span class="hero-meta-item">耗时 <strong class="mono">${esc(formatDuration(curRun.totalDurationMs))}</strong></span>
        <span class="hero-meta-item">Token <strong class="mono">${esc(formatTokens(curRun.totalTokens))}</strong></span>
      </div>
    `;
  }

  // 2. Causal Tainting Pipeline DAG
  const dagSig = computeDagSignature(curRun, curSpans, curActiveStep);
  if (dagSig !== slotSigs.dag) {
    slotSigs.dag = dagSig;
    if (slots.dagSubtitle) {
      slots.dagSubtitle.textContent = curActiveStep
        ? `当前 Step #${curActiveStep.stepIndex}（${curActiveStep.phaseLabel}），验收完成后将原地染色定型 · 点击起点查看首轮输入，点击步骤查看详情`
        : '悬停节点高亮因果链路；点击起点节点查看完整首轮输入，点击步骤节点查看执行详情';
    }
    dagController.update(curRun, curSpans, curActiveStep, state.focusedSpanId);
    if (state.drawerSpanId === ROOT_NODE_ID) {
      renderStepDrawer();
    }
  }

  // 3. Single-run Dynamic (or legacy fallback) evaluation lattice
  const dimSig = Array.isArray(curRun.evalDimensions)
    ? curRun.evalDimensions.map((d) => `${d.id}:${d.kind}:${d.blocking}`).join(',')
    : 'legacy';
  const latticeSig = `${curRun.runId}|${dimSig}|${curSpans.map((s) => `${s.spanId}:${s.evalDigestOk}:${s.verdictClass}:${s.taintRole}:${s.metricValue ?? ''}:${s.metricDelta ?? ''}:${Array.isArray(s.evalResults) ? s.evalResults.map((r) => `${r.id}=${r.status}:${r.metricValue ?? ''}`).join(',') : ''}`).join('|')}`;
  if (latticeSig !== slotSigs.lattice) {
    slotSigs.lattice = latticeSig;
    const hasDyn = Array.isArray(curRun.evalDimensions) && curRun.evalDimensions.length > 0;
    const latticeTitle = hasDyn
      ? `本次任务动态评估体系点阵（共 ${curRun.evalDimensions.length} 维${curRun.leadAgent ? ' · 主 Agent 定制' : ''}）`
      : '本次任务评估体系点阵（传统兼容 4 维）';
    slots.lattice.innerHTML = `
      <div class="sec-head">
        <span class="sec-title">${esc(latticeTitle)}</span>
        <span class="sec-hint">点击任意项在右侧打开对应步骤详情与逐维证据</span>
      </div>
      ${renderSingleRunEvaluationLattice(curRun, curSpans)}
    `;
  }

  // 4. Metric trend
  const metricSig = `${curRun.runId}|${curRun.metricName ?? ''}|${curSpans.map((s) => `${s.spanId}:${s.metricValue ?? ''}:${s.taintRole}`).join('|')}`;
  if (metricSig !== slotSigs.metric) {
    slotSigs.metric = metricSig;
    const metricHtml = buildCompactMetricSvg(curSpans, curRun.metricName);
    if (metricHtml) {
      slots.metric.style.display = '';
      slots.metric.innerHTML = metricHtml;
    } else {
      slots.metric.style.display = 'none';
      slots.metric.innerHTML = '';
    }
  }

  // 5. Compact Step Summary List (Click any step / DAG node -> opens Step Inspector Side Drawer)
  const stepsSig = `${curRun.runId}|${curRun.metricName ?? ''}|${curSpans.map((s) => `${s.spanId}:${s.agentName ?? ''}:${s.taintRole}:${s.verdictClass}:${s.metricValue ?? ''}:${s.summary ?? ''}`).join('|')}`;
  if (stepsSig !== slotSigs.steps) {
    slotSigs.steps = stepsSig;
    slots.steps.innerHTML = `
      <div class="sec-head">
        <span class="sec-title">每步多角色执行明细（共 ${curSpans.length} 步）</span>
        <span class="sec-hint">点击任意步骤或在上方 DAG / 点阵中点击节点，从右侧打开完整角色与逐维评审侧边栏</span>
      </div>
      ${renderAllStepsTimeline(curSpans, curRun.metricName)}
    `;
    if (state.drawerSpanId) {
      renderStepDrawer();
    }
  }

  // 6. Readable launch config, agent roster & unboxed profile list (ZERO raw JSON card!)
  const roster = Array.isArray(curRun.roster) ? curRun.roster : [];
  const configSig = `${curRun.runId}|${curRun.bestTreeSha ?? ''}|${roster.length}|${curRun.leadPlanSummary ?? ''}|${invs.length}|${curCreation?.recoveryCount ?? 0}|${curCreation?.replanCount ?? 0}|${curCreation?.resumeCount ?? 0}|${profiles.length}`;
  if (configSig !== slotSigs.config) {
    slotSigs.config = configSig;
    const openKeys = captureOpenDetails(slots.config);
    const invRowsHtml =
      invs.length === 0
        ? '<tr><td colspan="5" class="muted">无 Agent 调用日志</td></tr>'
        : invs
            .map(
              (i) => {
                const am = actorMeta(i.agentRole);
                const identityLabel = i.agentName || i.agentId || i.flowId || '—';
                return `
          <tr>
            <td class="mono">#${i.stepIndex}</td>
            <td><span class="dot ${am.dot}"></span> ${esc(am.label)} · ${esc(identityLabel)}</td>
            <td>${esc(i.assignedBy ?? '—')}</td>
            <td class="mono">${esc(i.profileName ?? '—')} / ${esc(i.model ?? '—')}</td>
            <td class="mono">${i.durationMs != null ? formatDuration(i.durationMs) : '—'} · ${formatTokens(i.totalTokens)} tok</td>
          </tr>
        `;
              }
            )
            .join('');

    const rosterSummaryHtml =
      roster.length > 0
        ? `<div class="kv-row">
            <span class="kv-k">角色花名册</span>
            <span class="kv-v roster-inline">${roster
              .map((ag) => {
                const am = actorMeta(ag.agentRole);
                return `<span class="roster-chip"><span class="dot ${am.dot}"></span><strong>${esc(ag.agentName)}</strong> <span class="muted">(${esc(am.label)})</span></span>`;
              })
              .join('')}</span>
          </div>`
        : '';
    const leadSummaryHtml = curRun.leadPlanSummary
      ? `<div class="kv-row">
          <span class="kv-k">主 Agent 规划</span>
          <span class="kv-v">${esc(curRun.leadPlanSummary)}</span>
        </div>`
      : '';

    const profileRowsHtml =
      profiles.length === 0
        ? '<tr><td colspan="4" class="muted">未配置执行 Profile</td></tr>'
        : profiles
            .map(
              (p) => {
                const effTimeout = p.timeoutMs ?? cfg?.defaultTimeoutMs;
                const timeoutStr =
                  typeof effTimeout === 'number'
                    ? effTimeout >= 60000
                      ? `${Math.round(effTimeout / 60000)} 分钟`
                      : formatDuration(effTimeout)
                    : '—';
                return `
          <tr>
            <td class="mono">${esc(p.name ?? '—')}${p.isActive ? ' <span class="tone-ok">· 默认</span>' : ''}</td>
            <td>${esc(p.kind ?? p.driver ?? '—')}</td>
            <td class="mono">${esc(p.model ?? '默认')}</td>
            <td class="mono">${esc(timeoutStr)}</td>
          </tr>
        `;
              }
            )
            .join('');

    const cwdText = curCreation?.cwd ?? curRun.cwd ?? '—';
    const timeboxLabel = strat.timeboxMs
      ? strat.timeboxMs >= 60000
        ? `${Math.round(strat.timeboxMs / 60000)} 分钟`
        : `${Math.round(strat.timeboxMs / 1000)} 秒`
      : '不限';
    const metricSummary = curRun.metricName
      ? `${curRun.metricName}（${curRun.metricDirection === 'lower_is_better' ? '越低越好' : '越高越好'}）`
      : '无数值指标（纯布尔断言）';

    slots.config.innerHTML = `
      <div class="sec-head">
        <span class="sec-title">运行配置与快照基线</span>
        <span class="sec-hint mono">${esc(curRun.runId)} · 起点 ${esc(shortSha(curRun.initialTreeSha))} → 最优 ${esc(shortSha(curRun.bestTreeSha))}</span>
      </div>
      <div class="kv-list">
        ${rosterSummaryHtml}
        ${leadSummaryHtml}
        <div class="kv-row">
          <span class="kv-k">目标仓库</span>
          <span class="kv-v mono" title="${esc(cwdText)}">${esc(cwdText)}</span>
        </div>
        <div class="kv-row">
          <span class="kv-k">步数与时间盒</span>
          <span class="kv-v">最多 ${esc(strat.maxSteps ?? '—')} 步 · ${esc(timeboxLabel)}</span>
        </div>
        <div class="kv-row">
          <span class="kv-k">保护与自愈</span>
          <span class="kv-v">同错 ${esc(strat.maxConsecutiveSameError ?? '—')} 次 / 无变更 ${esc(strat.maxNoChangeSteps ?? '—')} 次 · 纠偏 ${curCreation?.recoveryCount ?? 0}/${esc(strat.maxRecoveryAttempts ?? 0)}${curCreation?.replanCount ? `（主 Agent 复盘 ${curCreation.replanCount} 次）` : ''} · 续跑 ${curCreation?.resumeCount ?? 0}</span>
        </div>
        <div class="kv-row">
          <span class="kv-k">快照与验收指标</span>
          <span class="kv-v">${curCreation?.enableSnapshot ? '无损快照已开启' : '未开启快照'} · ${esc(metricSummary)}</span>
        </div>
      </div>
      <div class="config-disclosures">
        <details class="plain-toggle" data-detail-key="inv-table">
          <summary>查看全角色 Agent 调用谱系（${invs.length} 次调用）</summary>
          <div class="plain-toggle-body scroll-x">
            <table class="clean">
              <thead><tr><th>步序</th><th>角色与身份</th><th>派发来源</th><th>执行配置 / 模型</th><th>耗时与 Token</th></tr></thead>
              <tbody>${invRowsHtml}</tbody>
            </table>
          </div>
        </details>
        <details class="plain-toggle" data-detail-key="config-profiles">
          <summary>查看本机执行配置（${esc(cfg?.configPath ?? '~/.ddo-swarm/config.json')} · ${profiles.length} 个 Profile）</summary>
          <div class="plain-toggle-body scroll-x">
            <table class="clean">
              <thead><tr><th>Profile</th><th>驱动</th><th>模型</th><th>超时</th></tr></thead>
              <tbody>${profileRowsHtml}</tbody>
            </table>
          </div>
        </details>
      </div>
    `;
    restoreOpenDetails(slots.config, openKeys);
  }

  // 7. Role event stream
  patchEventsSlot();
}

function jumpToSpan(spanId) {
  if (!spanId) return;
  openStepDrawer(spanId);
}

document.addEventListener('click', () => {
  if (state.dropdownOpen) {
    state.dropdownOpen = false;
    syncDropdownVisualState();
    if (pendingRenderAfterDropdown) {
      pendingRenderAfterDropdown = false;
      render();
    }
  }
});

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    if (state.drawerSpanId) {
      closeStepDrawer();
    }
    if (state.dropdownOpen) {
      state.dropdownOpen = false;
      syncDropdownVisualState();
      if (pendingRenderAfterDropdown) {
        pendingRenderAfterDropdown = false;
        render();
      }
    }
    return;
  }
  if (state.drawerSpanId && (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight')) {
    const spans = state.detail?.spans ?? [];
    const navOrder = [ROOT_NODE_ID, ...spans.map((s) => s.spanId)];
    const idx = navOrder.indexOf(state.drawerSpanId);
    if (idx >= 0) {
      const nextIdx = ev.key === 'ArrowLeft' ? idx - 1 : idx + 1;
      if (nextIdx >= 0 && nextIdx < navOrder.length) {
        ev.preventDefault();
        const nextId = navOrder[nextIdx];
        if (nextId === ROOT_NODE_ID) {
          openRootDrawer();
        } else {
          openStepDrawer(nextId, state.drawerTab);
        }
      }
    }
  }
});

app.ontoolinput = () => {
  if (!state.overview) {
    state.loading = true;
    render();
  }
};

app.ontoolresult = (result) => {
  const sc = result?.structuredContent;
  if (sc && sc.code === 20000) {
    syncEpoch += 1;
    if (sc.overview) {
      state.overview = sc.overview;
      for (const r of sc.overview.runs ?? []) state.knownRunIds.add(r.runId);
    }
    if (sc.selectedRun) {
      state.detail = sc.selectedRun;
      state.selectedRunId = sc.selectedRun.run?.runId ?? state.selectedRunId;
      state.events = sc.selectedRun.eventsPage?.events ?? [];
      state.lastSeq = sc.selectedRun.eventsPage?.lastSeq ?? 0;
      state.hasMoreEvents = Boolean(sc.selectedRun.eventsPage?.hasMore);
    } else if (sc.overview?.runs?.length > 0 && !state.selectedRunId) {
      state.selectedRunId = sc.overview.runs[0].runId;
    }
    state.lastDataSignature = computeSignature(
      state.overview,
      state.detail,
      state.events.length,
      state.lastSeq
    );
    state.error = null;
    state.loading = false;
    render();
    scheduleRealtimeSync();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function bootstrap() {
  try {
    await app.connect();
    state.hostCapabilities = app.getHostCapabilities() ?? {};
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

    setTimeout(() => {
      if (!state.overview) {
        silentSync({ forceRender: true });
      }
    }, 150);
  } catch (err) {
    state.error = `握手失败：${err instanceof Error ? err.message : String(err)}`;
    state.loading = false;
    render();
  }
}

bootstrap();

window.addEventListener('error', (ev) => {
  state.error = `UI 运行错误：${ev.message || 'unknown error'}`;
  state.loading = false;
  render();
});

window.addEventListener('unhandledrejection', (ev) => {
  const reason = ev.reason instanceof Error ? ev.reason.message : String(ev.reason);
  state.error = `异步调用异常：${reason}`;
  state.loading = false;
  render();
});

window.addEventListener('pagehide', () => {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (dagController) {
    dagController.destroy();
  }
});
