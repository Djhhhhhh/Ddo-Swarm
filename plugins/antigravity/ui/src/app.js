import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { shortSha, taintMeta, verdictLabel } from './dag-model.js';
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

function statusMeta(status, stopReason) {
  if (status === 'running') return { label: '运行中', dot: 'accent' };
  if (status === 'tampered' || stopReason === 'eval_tampered') {
    return { label: '作弊已拦截', dot: 'err' };
  }
  if (status === 'completed' && stopReason === 'target_reached') {
    return { label: '达标完成', dot: 'ok' };
  }
  if (status === 'completed') return { label: '已完成', dot: 'ok' };
  if (status === 'stopped') return { label: '看门狗熔断', dot: 'warn' };
  if (status === 'failed') return { label: '执行异常', dot: 'err' };
  return { label: status || '未知', dot: 'muted' };
}

function actorMeta(actorRole) {
  if (actorRole === 'orchestrator') return { label: '主流程', dot: 'accent' };
  if (actorRole === 'verifier') return { label: '裁判', dot: 'ok' };
  return { label: '子Agent', dot: 'purple' };
}

function strategyLabel(mode, windowSize) {
  if (mode === 'window') return `window（每 ${windowSize ?? 2} 步统一验收）`;
  return 'ratchet（变好保留，失败立即回退）';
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
 * Rows = 4 non-compensatory evaluation gates; Columns = steps #1..#N of this run.
 */
function renderSingleRunEvaluationLattice(spans) {
  if (spans.length === 0) {
    return '<div class="muted" style="font-size:12px;">等待首步验收数据…</div>';
  }

  const colHeads = spans
    .map(
      (sp) =>
        `<th>Step #${sp.stepIndex}${sp.metricValue != null ? ` <span class="mono" style="color:var(--fg);">(${sp.metricValue})</span>` : ''}</th>`
    )
    .join('');

  const dimensions = [
    {
      name: '① 防篡改指纹锁',
      evalCell: (sp) =>
        sp.evalDigestOk !== false
          ? { dot: 'ok', text: '完好' }
          : { dot: 'err', text: '被篡改' },
    },
    {
      name: '② 编译与运行健康',
      evalCell: (sp) => {
        if (sp.evalDigestOk === false) return { dot: 'muted', text: '已熔断' };
        if (sp.verdictClass === 'ENV_OR_COMPILE_BROKEN') return { dot: 'err', text: '编译/环境错' };
        return { dot: 'ok', text: '正常退出' };
      },
    },
    {
      name: '③ 断言与指标达标',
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
      name: '④ 主干采纳与染色',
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
          return `<td><button class="lattice-cell" data-jump-span="${esc(sp.spanId)}"><span class="dot ${res.dot}"></span><span>${esc(res.text)}</span></button></td>`;
        })
        .join('');
      return `<tr><td class="dim-name">${esc(dim.name)}</td>${tds}</tr>`;
    })
    .join('');

  return `
    <div class="scroll-x">
      <table class="clean">
        <thead><tr><th>评估硬门禁维度</th>${colHeads}</tr></thead>
        <tbody>${bodyRows}</tbody>
      </table>
    </div>
  `;
}

function buildCompactMetricSvg(spans, metricName) {
  const pts = spans.filter((s) => typeof s.metricValue === 'number' && Number.isFinite(s.metricValue));
  if (pts.length === 0) return '';
  const width = 520;
  const height = 88;
  const padL = 36;
  const padR = 16;
  const padT = 18;
  const padB = 20;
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
  const line = pts.map((p, i) => `${xOf(i).toFixed(1)},${yOf(p.metricValue).toFixed(1)}`).join(' ');
  const dots = pts
    .map((p, i) => {
      const cx = xOf(i).toFixed(1);
      const cy = yOf(p.metricValue).toFixed(1);
      const col = taintMeta(p.taintRole).color;
      return `<circle cx="${cx}" cy="${cy}" r="4" fill="${col}" class="dag-node-g" data-jump-span="${esc(p.spanId)}" /><text x="${cx}" y="${(Number(cy) - 7).toFixed(1)}" text-anchor="middle" font-size="12" font-family="monospace" fill="var(--fg)">${p.metricValue}</text><text x="${cx}" y="${height - 4}" text-anchor="middle" font-size="12" fill="var(--fg-muted)">#${p.stepIndex}</text>`;
    })
    .join('');

  return `
    <div class="sec-head">
      <span class="sec-title">指标走势 · ${esc(metricName ?? 'metric')}</span>
    </div>
    <div class="scroll-x">
      <svg viewBox="0 0 ${width} ${height}" width="100%" style="max-width:520px;height:auto;" role="img" aria-label="指标趋势">
        <line x1="${padL}" y1="${height - padB}" x2="${width - padR}" y2="${height - padB}" stroke="var(--line)" />
        <polyline points="${line}" fill="none" stroke="var(--accent)" stroke-width="1.8" />
        ${dots}
      </svg>
    </div>
  `;
}

function renderAllStepsTimeline(spans) {
  if (spans.length === 0) {
    return '<div class="muted" style="font-size:12px;">尚无步骤执行记录。</div>';
  }
  const canCtx = Boolean(state.hostCapabilities?.updateModelContext);
  const stepIndexBySpanId = new Map(spans.map((s) => [s.spanId, s.stepIndex]));

  return spans
    .map((sp) => {
      const tm = taintMeta(sp.taintRole);
      const isFocused = sp.spanId === state.focusedSpanId;
      const parentLabel = sp.parentSpanId
        ? stepIndexBySpanId.has(sp.parentSpanId)
          ? `Step #${stepIndexBySpanId.get(sp.parentSpanId)}`
          : sp.parentSpanId
        : '初始代码树';
      const stepOriginTag = sp.isResumedStep
        ? ' · 原地续跑'
        : sp.isRecoveryStep
          ? ` · 看门狗纠偏(${sp.recoveryReason ?? 'watchdog'})`
          : '';
      return `
        <article id="step-${esc(sp.spanId)}" data-step-span="${esc(sp.spanId)}" class="step-block ${isFocused ? 'focused' : ''}">
          <div class="step-head">
            <div class="step-head-left">
              <span class="dot ${tm.dot}"></span>
              <span class="step-num">Step #${sp.stepIndex} · ${esc(tm.label)}${esc(stepOriginTag)}</span>
              <span class="step-reason">${esc(sp.taintReason)}</span>
            </div>
            ${canCtx ? `<button class="ghost-btn cta btn-attach-step" data-span-id="${esc(sp.spanId)}">发给对话排查 →</button>` : ''}
          </div>
          <div class="cols-3">
            <div class="col">
              <div class="col-head"><span class="dot accent"></span><span>主流程派发输入</span></div>
              <div class="col-meta">阶段 ${esc(sp.flowId)} · 基于 ${esc(parentLabel)}</div>
              ${
                sp.resumeGuidance
                  ? `<div class="col-feedback">续跑补充指令：${esc(sp.resumeGuidance)}</div>`
                  : ''
              }
              ${
                sp.priorFeedbackInjected
                  ? `<div class="col-feedback">带入上一步反馈：${esc(sp.priorFeedbackInjected)}</div>`
                  : ''
              }
              <p class="col-text">${esc(sp.dispatchGoal ?? '（无派发目标记录）')}</p>
              ${
                sp.dispatchPrompt
                  ? `<details class="inline-more" data-detail-key="prompt-${esc(sp.spanId)}"><summary>展开完整派发指令</summary><pre>${esc(sp.dispatchPrompt)}</pre></details>`
                  : ''
              }
            </div>

            <div class="col">
              <div class="col-head"><span class="dot purple"></span><span>子 Agent 执行产出</span></div>
              <div class="col-meta">${esc(sp.profileName)} · ${esc(sp.model ?? '—')} (${esc(sp.driverKind ?? '—')})</div>
              <p class="col-text">${esc(sp.agentOutput ?? '（无文本输出记录）')}</p>
              <div class="col-meta">
                ${sp.parentCallId ? `子调用 ← ${esc(sp.parentCallId)}` : '主流程直派'} · ${esc(sp.callId)}<br/>
                代码树 ${sp.treeChanged === false ? '无变动' : `${esc(shortSha(sp.preTreeSha))} → ${esc(shortSha(sp.postTreeSha))}`} · ${sp.durationMs}ms · ${sp.totalTokens ?? '—'} tok
              </div>
            </div>

            <div class="col">
              <div class="col-head"><span class="dot ${tm.dot}"></span><span>宿主机裁判验收</span></div>
              <div class="col-meta">${esc(verdictLabel(sp.verdictClass))} · 指纹锁 ${sp.evalDigestOk !== false ? '正常' : `篡改(${esc((sp.tamperedPaths ?? []).join(','))})`}${sp.metricValue != null ? ` · 得分 ${sp.metricValue}` : ''}</div>
              <p class="col-text">${esc(sp.summary ?? '—')}</p>
              ${sp.errorFingerprint ? `<div class="col-meta" style="color:var(--err);">错误指纹 ${esc(sp.errorFingerprint)}</div>` : ''}
            </div>
          </div>
        </article>
      `;
    })
    .join('');
}

function summarizeEventBrief(ev) {
  const p = ev.payload ?? {};
  if (ev.event === 'flow_start') {
    return `策略=${p.strategy?.mode ?? '—'} · 阶段=${(p.flowIds ?? []).join(',')} · 初始树=${shortSha(p.initialTreeSha)}`;
  }
  if (ev.event === 'flow_resume') {
    return `从 Step #${p.resumedFromStep ?? 0} 原地续跑 · 基线=${shortSha(p.bestTreeSha)}${p.workspaceModifiedExternally ? '（保留外部手改）' : ''}${p.resetToBest ? '（已复位至最优树）' : ''}`;
  }
  if (ev.event === 'watchdog_recovery') {
    return `第 ${p.attempt ?? 1}/${p.maxAttempts ?? 1} 次同 Run 纠偏 (${p.stopReason ?? 'watchdog'}) · ${p.fromProfile ?? '—'} → ${p.toProfile ?? '—'}`;
  }
  if (ev.event === 'call_start') {
    return `派发 Step #${p.metadata?.stepIndex ?? p.attempt ?? '?'} → ${p.profileName ?? '—'} (${ev.callId ?? '—'})`;
  }
  if (ev.event === 'call_end') {
    const out = p.data?.outputText ?? '';
    return out ? out.slice(0, 100) : `完成 (${p.data?.model ?? '—'})`;
  }
  if (ev.event === 'span_snapshot') {
    return `${shortSha(p.preTreeSha)} → ${shortSha(p.postTreeSha)}`;
  }
  if (ev.event === 'span_eval') {
    return `${verdictLabel(p.verdictClass)}${p.metricValue != null ? ` (${p.metricValue})` : ''} · ${p.summary ?? ''}`;
  }
  if (ev.event === 'span_decision') {
    return `裁决 ${p.branchOutcome}${p.bestMetric != null ? ` · 最优 ${p.bestMetric}` : ''}`;
  }
  if (ev.event === 'flow_end') {
    return `结束 ${p.status ?? '—'} (${p.stopReason ?? '—'})`;
  }
  return p.text ? String(p.text).slice(0, 100) : JSON.stringify(p).slice(0, 100);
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

    // Auto-focus a brand-new active run if one starts while user is watching.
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
  // 1s live incremental sync while a run is active; 3s idle watch for newly triggered runs.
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
        <div id="dag-subtitle" class="muted" style="font-size:12px;">悬停节点高亮因果链路；点击节点定位下方步骤明细</div>
        <div id="dag-wrap" class="dag-wrap"></div>
      </section>
      <section id="slot-lattice" class="section"></section>
      <section id="slot-metric" class="section" style="display:none;"></section>
      <section id="slot-steps" class="section"></section>
      <section id="slot-config" class="section"></section>
      <section id="slot-events" class="section"></section>
    </main>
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

  dagController = createDagController(slots.dagWrap, {
    onSelectSpan: (spanId) => jumpToSpan(spanId),
  });

  // Event delegation on persistent containers avoids re-binding churn.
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
    const btn = ev.target?.closest?.('button.btn-attach-step');
    const spanId = btn?.getAttribute?.('data-span-id');
    if (spanId) attachSpanToChat(spanId);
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
        <span class="brand">Ddo-Swarm</span>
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
        <span class="live-indicator" title="自动静默实时同步，无需手动刷新">
          <span class="dot ${activeCount > 0 ? 'accent pulse' : 'ok pulse'}"></span>
          <span>${activeCount > 0 ? '运行中 · 实时同步' : '实时监测中'}</span>
        </span>
        ${canMsg && curRun && (curRun.status === 'stopped' || curRun.status === 'failed') ? '<button id="btn-resume-run" class="ghost-btn cta">▶ 原 Run 续跑</button>' : ''}
        ${canMsg ? '<button id="btn-new-run" class="ghost-btn cta">+ 发起运行</button>' : ''}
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
    ['all', '全部角色'],
    ['orchestrator', '主流程'],
    ['sub_agent', '子Agent'],
    ['verifier', '宿主机裁判'],
  ];
  const filteredEvents =
    state.actorFilter === 'all'
      ? state.events
      : state.events.filter((e) => e.actorRole === state.actorFilter);

  const eventRowsHtml =
    filteredEvents.length === 0
      ? '<div class="muted" style="padding:10px 4px;">暂无事件。</div>'
      : filteredEvents
          .map((ev) => {
            const am = actorMeta(ev.actorRole);
            return `
              <details class="log-line" data-detail-key="ev-${esc(ev.seq ?? 0)}">
                <summary>
                  <span class="muted">#${String(ev.seq ?? 0).padStart(3, '0')}</span>
                  <span class="muted">${esc(shortTime(ev.ts))}</span>
                  <span class="log-actor"><span class="dot ${am.dot}"></span>${esc(am.label)}</span>
                  <span style="font-weight:600;">${esc(ev.event)}</span>
                  <span class="log-brief">${esc(summarizeEventBrief(ev))}</span>
                </summary>
                <pre class="log-json">${esc(JSON.stringify(ev.payload ?? {}, null, 2))}</pre>
              </details>
            `;
          })
          .join('');

  slots.events.innerHTML = `
    <div class="sec-head">
      <span class="sec-title">角色事件流（${state.events.length} 条）</span>
      <div class="filter-strip">
        ${roleFilters
          .map(
            ([v, lbl]) =>
              `<button class="ghost-btn actor-filter ${state.actorFilter === v ? 'active' : ''}" data-actor="${v}">${lbl}</button>`
          )
          .join('')}
      </div>
    </div>
    <div class="log-list">${eventRowsHtml}</div>
    ${state.hasMoreEvents ? '<div><button id="btn-more-events" class="ghost-btn cta">加载更多事件</button></div>' : ''}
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

  // 1. Hero section
  const heroSig = `${curRun.runId}|${curRun.title}|${curRun.goal ?? ''}|${curRun.status}|${curRun.stopReason ?? ''}|${curRun.bestMetric ?? ''}|${curRun.keptCount}/${curRun.totalSteps}|${curRun.quarantineCount}|${curRun.totalDurationMs}|${curRun.totalTokens}|${curActiveStep?.phase ?? ''}`;
  if (heroSig !== slotSigs.hero) {
    slotSigs.hero = heroSig;
    slots.hero.innerHTML = `
      <div class="hero-head">
        <h1 class="hero-title">${esc(curRun.title)}</h1>
        <span class="hero-status"><span class="dot ${curSt.dot}"></span>${esc(curSt.label)}${curActiveStep ? ` · Step #${curActiveStep.stepIndex} ${esc(curActiveStep.phaseLabel)}` : ''}${curRun.bestMetric != null ? ` · 最优 ${curRun.bestMetric}` : ''}</span>
      </div>
      ${curRun.goal ? `<p class="hero-goal">${esc(curRun.goal)}</p>` : ''}
      <div class="hero-meta">
        <span>仓库 <strong>${esc(repoBaseName(curRun.cwd))}</strong></span>
        <span>策略 <strong>${esc(strategyLabel(curRun.strategyMode, strat.windowSize))}</strong></span>
        <span>步骤 <strong>${curRun.keptCount}/${curRun.totalSteps} 保留</strong>${curRun.quarantineCount ? ` · 作弊拦截 ${curRun.quarantineCount}` : ''}</span>
        <span>耗时 <strong>${curRun.totalDurationMs}ms</strong></span>
        <span>Token <strong>${curRun.totalTokens || '—'}</strong></span>
        <span class="mono">${esc(curRun.runId)}</span>
      </div>
    `;
  }

  // 2. Causal Tainting Pipeline DAG (incremental Keyed SVG controller — never tears down DOM!)
  const dagSig = computeDagSignature(curRun, curSpans, curActiveStep);
  if (dagSig !== slotSigs.dag) {
    slotSigs.dag = dagSig;
    if (slots.dagSubtitle) {
      slots.dagSubtitle.textContent = curActiveStep
        ? `当前 Step #${curActiveStep.stepIndex}（${curActiveStep.phaseLabel}），验收完成后将原地染色定型 · 点击节点定位步骤明细`
        : '悬停节点高亮因果链路；点击节点定位下方步骤明细';
    }
    dagController.update(curRun, curSpans, curActiveStep, state.focusedSpanId);
  }

  // 3. Single-run 4-dimension evaluation lattice
  const latticeSig = `${curRun.runId}|${curSpans.map((s) => `${s.spanId}:${s.evalDigestOk}:${s.verdictClass}:${s.taintRole}:${s.metricValue ?? ''}:${s.metricDelta ?? ''}`).join('|')}`;
  if (latticeSig !== slotSigs.lattice) {
    slotSigs.lattice = latticeSig;
    slots.lattice.innerHTML = `
      <div class="sec-head">
        <span class="sec-title">本次任务 4 维评估体系点阵</span>
        <span class="muted" style="font-size:12px;">点击任意格定位下方对应步骤明细</span>
      </div>
      ${renderSingleRunEvaluationLattice(curSpans)}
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

  // 5. All steps three-role audit timeline (preserve open details; focus toggles happen in place)
  const stepsSig = `${curRun.runId}|${state.hostCapabilities?.updateModelContext ? 1 : 0}|${curSpans.map((s) => `${s.spanId}:${s.taintRole}:${s.verdictClass}:${s.metricValue ?? ''}:${s.summary ?? ''}`).join('|')}`;
  if (stepsSig !== slotSigs.steps) {
    slotSigs.steps = stepsSig;
    const openKeys = captureOpenDetails(slots.steps);
    slots.steps.innerHTML = `
      <div class="sec-head">
        <span class="sec-title">每步三角色执行明细（共 ${curSpans.length} 步）</span>
        <div class="legend">
          <span class="legend-i"><span class="dot accent"></span>主流程派发</span>
          <span class="legend-i"><span class="dot purple"></span>子 Agent 执行</span>
          <span class="legend-i"><span class="dot ok"></span>宿主机裁判</span>
        </div>
      </div>
      ${renderAllStepsTimeline(curSpans)}
    `;
    restoreOpenDetails(slots.steps, openKeys);
  }

  // 6. Launch config & sub-agent lineage
  const configSig = `${curRun.runId}|${curRun.bestTreeSha ?? ''}|${invs.length}|${curCreation?.recoveryCount ?? 0}|${curCreation?.resumeCount ?? 0}|${profiles.length}`;
  if (configSig !== slotSigs.config) {
    slotSigs.config = configSig;
    const openKeys = captureOpenDetails(slots.config);
    const invRowsHtml =
      invs.length === 0
        ? '<tr><td colspan="5" class="muted">无子 Agent 调用日志</td></tr>'
        : invs
            .map(
              (i) => `
          <tr>
            <td class="mono">#${i.stepIndex}</td>
            <td class="mono">${esc(i.flowId ?? '—')}</td>
            <td class="mono">${esc(i.profileName ?? '—')} / ${esc(i.model ?? '—')} (${esc(i.driverKind ?? '—')})</td>
            <td class="mono">${esc(i.callId ?? '—')}${i.parentCallId ? ` ← ${esc(i.parentCallId)}` : ' · 直派'}</td>
            <td class="mono">${i.durationMs != null ? `${i.durationMs}ms` : '—'} · ${i.totalTokens ?? '—'} tok</td>
          </tr>
        `
            )
            .join('');

    slots.config.innerHTML = `
      <div class="sec-head">
        <span class="sec-title">启动配置与子 Agent 谱系</span>
        <span class="mono muted" style="font-size:12px;">起点 ${esc(shortSha(curRun.initialTreeSha))} → 最优 ${esc(shortSha(curRun.bestTreeSha))}</span>
      </div>
      <div class="kv-grid">
        <div><div class="kv-k">目标仓库 (cwd)</div><div class="kv-v">${esc(curCreation?.cwd ?? curRun.cwd)}</div></div>
        <div><div class="kv-k">步数上限 / 时间盒</div><div class="kv-v">maxSteps=${esc(strat.maxSteps ?? '—')} · timebox=${strat.timeboxMs ? `${Math.round(strat.timeboxMs / 1000)}s` : '—'}</div></div>
        <div><div class="kv-k">看门狗阈值与自愈</div><div class="kv-v">同错=${esc(strat.maxConsecutiveSameError ?? '—')} · 无变更=${esc(strat.maxNoChangeSteps ?? '—')} · 自动纠偏=${esc(strat.maxRecoveryAttempts ?? 0)}次（已纠偏 ${curCreation?.recoveryCount ?? 0} / 续跑 ${curCreation?.resumeCount ?? 0}）</div></div>
        <div><div class="kv-k">无损快照 / 目标指标</div><div class="kv-v">${curCreation?.enableSnapshot ? '开启' : '关闭'} · ${curRun.metricName ? `${esc(curRun.metricName)} (${esc(curRun.metricDirection ?? '')})` : '无数值指标'}</div></div>
      </div>
      <div class="scroll-x">
        <table class="clean">
          <thead><tr><th>步序</th><th>阶段</th><th>子 Agent（profile / model / driver）</th><th>callId / 层级</th><th>耗时与 Token</th></tr></thead>
          <tbody>${invRowsHtml}</tbody>
        </table>
      </div>
      <details class="inline-more" data-detail-key="config-json">
        <summary>查看本机系统配置（${esc(cfg?.configPath ?? '~/.ddo-swarm/config.json')} · ${profiles.length} 个 Profile）</summary>
        <pre>${esc(JSON.stringify(cfg ?? {}, null, 2))}</pre>
      </details>
    `;
    restoreOpenDetails(slots.config, openKeys);
  }

  // 7. Role event stream
  patchEventsSlot();
}

function jumpToSpan(spanId) {
  if (!spanId) return;
  state.focusedSpanId = spanId;
  // In-place highlight update: zero DOM rebuild, preserves DAG scroll & animations!
  if (dagController) {
    dagController.setSelected(spanId);
  }
  if (slots.steps) {
    slots.steps.querySelectorAll('article.step-block').forEach((el) => {
      el.classList.toggle('focused', el.getAttribute('data-step-span') === spanId);
    });
  }
  const target = document.getElementById(`step-${spanId}`);
  if (target) {
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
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
  if (ev.key === 'Escape' && state.dropdownOpen) {
    state.dropdownOpen = false;
    syncDropdownVisualState();
    if (pendingRenderAfterDropdown) {
      pendingRenderAfterDropdown = false;
      render();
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
