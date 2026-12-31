import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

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

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function shortSha(sha) {
  return sha ? String(sha).slice(0, 8) : '—';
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

function taintMeta(taintRole) {
  if (taintRole === 'WINNING_SPINE') {
    return { label: '胜出主干', color: 'var(--ok)', dot: 'ok' };
  }
  if (taintRole === 'TAMPER_QUARANTINED') {
    return { label: '作弊隔离', color: 'var(--err)', dot: 'err' };
  }
  if (taintRole === 'PROPAGATED_FAIL') {
    return { label: '传导污染', color: 'var(--warn)', dot: 'warn' };
  }
  if (taintRole === 'WINDOW_HOLD') {
    return { label: '窗口暂存', color: 'var(--accent)', dot: 'accent' };
  }
  return { label: '原始根因', color: 'var(--warn)', dot: 'warn' };
}

function verdictLabel(v) {
  if (v === 'PASS_IMPROVED') return '指标提升';
  if (v === 'PASS') return '验收通过';
  if (v === 'METRIC_REGRESSED') return '指标退化';
  if (v === 'ASSERT_FAILED') return '断言失败';
  if (v === 'ENV_OR_COMPILE_BROKEN') return '语法/环境报错';
  if (v === 'REWARD_HACKING_SUSPECTED') return '篡改验收资产';
  return v || '—';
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

function computeSignature(ov, detail, eventsCount, lastSeq) {
  const runsSig = (ov?.runs ?? [])
    .map((r) => `${r.runId}:${r.status}:${r.totalSteps}:${r.bestMetric ?? ''}`)
    .join('|');
  const spansSig = (detail?.spans ?? [])
    .map((s) => `${s.spanId}:${s.branchOutcome}:${s.metricValue ?? ''}`)
    .join('|');
  return `${runsSig}::${detail?.run?.runId ?? ''}::${spansSig}::${eventsCount}:${lastSeq}`;
}

/**
 * True branching Pipeline DAG SVG:
 * Row 0 = Orchestrator root -> WINNING_SPINE / WINDOW_HOLD horizontal main lane;
 * Rows >= 1 = failed / reset / quarantined spans branching cleanly downward from their true parentSpanId.
 */
function buildPipelineDagSvg(run, spans, focusedSpanId) {
  const padX = 56;
  const padY = 54;
  const colStep = 148;
  const rowStep = 74;

  const rootKey = '__orchestrator__';
  const pos = new Map();
  pos.set(rootKey, { x: padX, y: padY, col: 0, row: 0 });

  let spineCol = 0;
  const occupiedMaxRowByCol = new Map([[0, 0]]);

  for (const sp of spans) {
    const pKey = sp.parentSpanId && pos.has(sp.parentSpanId) ? sp.parentSpanId : rootKey;
    const pPos = pos.get(pKey);
    const isSpine =
      sp.taintRole === 'WINNING_SPINE' ||
      (sp.taintRole === 'WINDOW_HOLD' && (sp.onWinningSpine || run.status === 'running'));

    let col;
    let row;
    if (isSpine) {
      spineCol = Math.max(spineCol + 1, pPos.col + 1);
      col = spineCol;
      row = 0;
      occupiedMaxRowByCol.set(col, Math.max(occupiedMaxRowByCol.get(col) ?? 0, 0));
    } else {
      col = pPos.col + 1;
      const prevMax = occupiedMaxRowByCol.get(col) ?? 0;
      row = Math.max(1, prevMax + 1);
      occupiedMaxRowByCol.set(col, row);
    }

    pos.set(sp.spanId, {
      x: padX + col * colStep,
      y: padY + row * rowStep,
      col,
      row,
    });
  }

  let maxCol = 0;
  let maxRow = 0;
  for (const p of pos.values()) {
    if (p.col > maxCol) maxCol = p.col;
    if (p.row > maxRow) maxRow = p.row;
  }

  const width = Math.max(460, padX * 2 + maxCol * colStep + 60);
  const height = Math.max(122, padY * 2 + maxRow * rowStep + 26);

  const defs = `
    <defs>
      <marker id="arr-ok" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--ok)" />
      </marker>
      <marker id="arr-warn" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse">
        <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--warn)" />
      </marker>
      <marker id="arr-err" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse">
        <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--err)" />
      </marker>
      <marker id="arr-accent" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse">
        <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="var(--accent)" />
      </marker>
    </defs>
  `;

  const edges = [];
  const nodes = [];

  nodes.push(`
    <g>
      <circle cx="${padX}" cy="${padY}" r="11" fill="var(--bg)" stroke="var(--accent)" stroke-width="2.2" />
      <circle cx="${padX}" cy="${padY}" r="4" fill="var(--accent)" />
      <text x="${padX}" y="${padY - 19}" text-anchor="middle" font-size="12" font-weight="600" fill="var(--fg)">主流程</text>
      <text x="${padX}" y="${padY + 26}" text-anchor="middle" font-size="12" font-family="monospace" fill="var(--fg-muted)">${esc(shortSha(run.initialTreeSha))}</text>
    </g>
  `);

  for (const sp of spans) {
    const pKey = sp.parentSpanId && pos.has(sp.parentSpanId) ? sp.parentSpanId : rootKey;
    const p = pos.get(pKey);
    const c = pos.get(sp.spanId);
    const tm = taintMeta(sp.taintRole);

    const isWinning = sp.taintRole === 'WINNING_SPINE';
    const markerId =
      sp.taintRole === 'WINNING_SPINE'
        ? 'arr-ok'
        : sp.taintRole === 'TAMPER_QUARANTINED'
          ? 'arr-err'
          : sp.taintRole === 'WINDOW_HOLD'
            ? 'arr-accent'
            : 'arr-warn';
    const dash = isWinning ? '' : 'stroke-dasharray="4 4"';
    const strokeW = isWinning ? '2.2' : '1.6';

    const startX = p.x + 14;
    const endX = c.x - 16;
    const midX = (startX + endX) / 2;
    let pathD;
    if (p.y === c.y && c.col - p.col > 1) {
      const arcY = Math.max(12, p.y - 38);
      pathD = `M ${startX} ${p.y} C ${startX + 26} ${arcY}, ${endX - 26} ${arcY}, ${endX} ${c.y}`;
    } else if (p.y === c.y) {
      pathD = `M ${startX} ${p.y} L ${endX} ${c.y}`;
    } else {
      pathD = `M ${startX} ${p.y} C ${midX} ${p.y}, ${midX} ${c.y}, ${endX} ${c.y}`;
    }

    edges.push(
      `<path d="${pathD}" fill="none" stroke="${tm.color}" stroke-width="${strokeW}" ${dash} opacity="${isWinning ? '0.95' : '0.75'}" marker-end="url(#${markerId})" />`
    );

    const isSel = sp.spanId === focusedSpanId;
    const stepTag = sp.isResumedStep ? ' · 续跑' : sp.isRecoveryStep ? ' · 纠偏' : '';
    const topLabel =
      sp.metricValue != null
        ? `#${sp.stepIndex} · ${sp.metricValue}${stepTag}`
        : `#${sp.stepIndex}${stepTag}`;
    const subLabel =
      sp.taintRole === 'TAMPER_QUARANTINED'
        ? '作弊拦截'
        : sp.taintRole === 'WINNING_SPINE'
          ? (sp.metricDelta != null ? `主干 ${sp.metricDelta >= 0 ? '+' : ''}${sp.metricDelta}` : '主干保留')
          : sp.taintRole === 'WINDOW_HOLD'
            ? '窗口暂存'
            : verdictLabel(sp.verdictClass);

    let glyph = '';
    if (sp.taintRole === 'WINNING_SPINE') {
      glyph = `<circle cx="${c.x}" cy="${c.y}" r="10" fill="var(--ok)" />`;
    } else if (sp.taintRole === 'WINDOW_HOLD') {
      glyph = `<circle cx="${c.x}" cy="${c.y}" r="10" fill="var(--bg)" stroke="var(--accent)" stroke-width="2.2" /><circle cx="${c.x}" cy="${c.y}" r="4" fill="var(--accent)" />`;
    } else if (sp.taintRole === 'TAMPER_QUARANTINED') {
      glyph = `<circle cx="${c.x}" cy="${c.y}" r="10" fill="var(--bg)" stroke="var(--err)" stroke-width="2.2" /><line x1="${c.x - 4}" y1="${c.y - 4}" x2="${c.x + 4}" y2="${c.y + 4}" stroke="var(--err)" stroke-width="2" /><line x1="${c.x + 4}" y1="${c.y - 4}" x2="${c.x - 4}" y2="${c.y + 4}" stroke="var(--err)" stroke-width="2" />`;
    } else if (sp.taintRole === 'PROPAGATED_FAIL') {
      glyph = `<circle cx="${c.x}" cy="${c.y}" r="10" fill="var(--bg)" stroke="var(--warn)" stroke-width="1.8" stroke-dasharray="3 2" /><circle cx="${c.x}" cy="${c.y}" r="3" fill="var(--warn)" />`;
    } else {
      glyph = `<circle cx="${c.x}" cy="${c.y}" r="10" fill="var(--bg)" stroke="var(--warn)" stroke-width="2.2" /><circle cx="${c.x}" cy="${c.y}" r="3.5" fill="var(--err)" />`;
    }

    nodes.push(`
      <g class="dag-node-g ${isSel ? 'selected' : ''}" data-jump-span="${esc(sp.spanId)}">
        <circle class="node-ring" cx="${c.x}" cy="${c.y}" r="16" fill="none" stroke="var(--accent)" stroke-width="1.8" opacity="0.75" />
        ${sp.highWasteFlag ? `<circle cx="${c.x}" cy="${c.y}" r="13.5" fill="none" stroke="var(--warn)" stroke-width="1.2" stroke-dasharray="2.5 2.5" />` : ''}
        ${glyph}
        <text x="${c.x}" y="${c.y - 18}" text-anchor="middle" font-size="12" font-weight="600" fill="${isSel ? 'var(--accent)' : 'var(--fg)'}">${esc(topLabel)}</text>
        <text x="${c.x}" y="${c.y + 25}" text-anchor="middle" font-size="12" fill="${isWinning ? 'var(--fg-sub)' : 'var(--fg-muted)'}">${esc(subLabel)}</text>
        <circle cx="${c.x}" cy="${c.y}" r="22" fill="transparent" />
      </g>
    `);
  }

  return `<svg viewBox="0 0 ${width} ${height}" width="100%" style="min-width:${Math.min(width, 500)}px;max-width:${width}px;height:auto;" role="img" aria-label="Pipeline DAG">${defs}${edges.join('')}${nodes.join('')}</svg>`;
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
    <div class="section">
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
        <article id="step-${esc(sp.spanId)}" class="step-block ${isFocused ? 'focused' : ''}">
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

function setToast(msg) {
  state.toast = msg;
  render();
  if (msg) {
    setTimeout(() => {
      if (state.toast === msg) {
        state.toast = '';
        render();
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
            // Incremental tail via afterSeq only while active or when overview detected progress.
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
          render();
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

    if (changed && !state.dropdownOpen) {
      render();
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
  if (runId === state.selectedRunId) {
    render();
    return;
  }
  render();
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
      render();
    }
  } catch (err) {
    if (reqRunId !== state.selectedRunId || reqEpoch !== syncEpoch) return;
    state.error = err instanceof Error ? err.message : String(err);
    render();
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

function render() {
  const root = document.getElementById('root');
  if (!root) return;

  // Preserve open <details> disclosures across live re-renders.
  const openDetailKeys = new Set();
  root.querySelectorAll('details[open][data-detail-key]').forEach((el) => {
    const key = el.getAttribute('data-detail-key');
    if (key) openDetailKeys.add(key);
  });

  if (state.loading && !state.overview) {
    root.innerHTML = '<div class="empty muted">正在连接 Ddo-Swarm…</div>';
    return;
  }

  const ov = state.overview;
  const runs = ov?.runs ?? [];
  const activeCount = ov?.activeRunningCount ?? 0;
  const canMsg = Boolean(state.hostCapabilities?.message);
  const curRun = state.detail?.run ?? runs[0] ?? null;
  const curCreation = state.detail?.creation ?? null;
  const curSpans = state.detail?.spans ?? [];
  const curSt = curRun ? statusMeta(curRun.status, curRun.stopReason) : null;
  const cfg = ov?.configSummary;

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

  const topbarHtml = `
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
    ${state.error ? `<div class="notice err">${esc(state.error)}</div>` : ''}
    ${state.toast ? `<div class="notice info">${esc(state.toast)}</div>` : ''}
  `;

  if (!ov || !ov.hasLedger || !curRun) {
    root.innerHTML = `
      ${topbarHtml}
      <div class="empty">
        <strong>暂无运行记录</strong>
        <div class="muted" style="font-size:12px;">启动任意任务后页面会自动实时出现轨迹，无需刷新：</div>
        <pre>node bin/ddo-swarm.js flow --spec ./task.flow.json --strategy ratchet --json</pre>
      </div>
    `;
    bindEvents();
    return;
  }

  const strat = curCreation?.strategy ?? {};
  const invs = curCreation?.invocations ?? [];
  const profiles = cfg?.profiles ?? [];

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

  root.innerHTML = `
    ${topbarHtml}
    <main class="flow">

      <!-- 1. 任务目标与总体结论 -->
      <section class="section">
        <div class="hero-head">
          <h1 class="hero-title">${esc(curRun.title)}</h1>
          <span class="hero-status"><span class="dot ${curSt.dot}"></span>${esc(curSt.label)}${curRun.bestMetric != null ? ` · 最优 ${curRun.bestMetric}` : ''}</span>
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
      </section>

      <!-- 2. 主从 Pipeline 因果染色 DAG -->
      <section class="section">
        <div class="sec-head">
          <span class="sec-title">Pipeline 因果染色 DAG</span>
          <div class="legend">
            <span class="legend-i"><span class="dot ok"></span>胜出主干</span>
            <span class="legend-i"><span class="dot warn"></span>原始根因 / 回退分支</span>
            <span class="legend-i"><span class="dot err"></span>作弊拦截</span>
            <span class="legend-i"><span class="dot accent"></span>窗口暂存</span>
          </div>
        </div>
        <div class="dag-wrap">${buildPipelineDagSvg(curRun, curSpans, state.focusedSpanId)}</div>
      </section>

      <!-- 3. 本次任务专属 4 维评估点阵（严守单 Run 作用域） -->
      <section class="section">
        <div class="sec-head">
          <span class="sec-title">本次任务 4 维评估体系点阵</span>
          <span class="muted" style="font-size:12px;">点击任意格定位下方对应步骤明细</span>
        </div>
        ${renderSingleRunEvaluationLattice(curSpans)}
      </section>

      <!-- 4. 指标走势（仅存在数值指标时呈现） -->
      ${buildCompactMetricSvg(curSpans, curRun.metricName)}

      <!-- 5. 全步骤三角色执行明细（一滚到底） -->
      <section class="section">
        <div class="sec-head">
          <span class="sec-title">每步三角色执行明细（共 ${curSpans.length} 步）</span>
          <div class="legend">
            <span class="legend-i"><span class="dot accent"></span>主流程派发</span>
            <span class="legend-i"><span class="dot purple"></span>子 Agent 执行</span>
            <span class="legend-i"><span class="dot ok"></span>宿主机裁判</span>
          </div>
        </div>
        ${renderAllStepsTimeline(curSpans)}
      </section>

      <!-- 6. 启动配置、子 Agent 谱系与角色事件流 -->
      <section class="section">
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
      </section>

      <!-- 7. 角色事件流 -->
      <section class="section">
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
      </section>

    </main>
  `;

  if (openDetailKeys.size > 0) {
    root.querySelectorAll('details[data-detail-key]').forEach((el) => {
      const key = el.getAttribute('data-detail-key');
      if (key && openDetailKeys.has(key)) el.open = true;
    });
  }

  bindEvents();
}

function jumpToSpan(spanId) {
  if (!spanId) return;
  state.focusedSpanId = spanId;
  render();
  const target = document.getElementById(`step-${spanId}`);
  if (target) {
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

function bindEvents() {
  const trigger = document.getElementById('dd-trigger');
  if (trigger) {
    trigger.addEventListener('click', (ev) => {
      ev.stopPropagation();
      state.dropdownOpen = !state.dropdownOpen;
      render();
    });
  }
  document.querySelectorAll('button.dd-item').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const nextId = btn.getAttribute('data-dd-run');
      if (nextId) selectRun(nextId);
    });
  });

  const newBtn = document.getElementById('btn-new-run');
  if (newBtn) {
    newBtn.addEventListener('click', () => requestNewRunInChat());
  }

  const resumeBtn = document.getElementById('btn-resume-run');
  if (resumeBtn) {
    resumeBtn.addEventListener('click', () => {
      const curRun = state.detail?.run ?? state.overview?.runs?.[0] ?? null;
      if (curRun) requestResumeRunInChat(curRun);
    });
  }

  document.querySelectorAll('[data-jump-span]').forEach((el) => {
    el.addEventListener('click', () => {
      const spanId = el.getAttribute('data-jump-span');
      if (spanId) jumpToSpan(spanId);
    });
  });

  document.querySelectorAll('button.btn-attach-step').forEach((btn) => {
    btn.addEventListener('click', () => {
      const spanId = btn.getAttribute('data-span-id');
      if (spanId) attachSpanToChat(spanId);
    });
  });

  document.querySelectorAll('button.actor-filter').forEach((btn) => {
    btn.addEventListener('click', () => {
      const actor = btn.getAttribute('data-actor') || 'all';
      if (actor !== state.actorFilter) {
        state.actorFilter = actor;
        render();
      }
    });
  });

  const moreBtn = document.getElementById('btn-more-events');
  if (moreBtn) {
    moreBtn.addEventListener('click', () => loadMoreEvents());
  }
}

document.addEventListener('click', () => {
  if (state.dropdownOpen) {
    state.dropdownOpen = false;
    render();
  }
});

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && state.dropdownOpen) {
    state.dropdownOpen = false;
    render();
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
});
