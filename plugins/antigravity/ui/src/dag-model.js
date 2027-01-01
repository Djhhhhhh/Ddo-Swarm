/**
 * Pure deterministic layout, causal lineage closure, and animation-intent diffing
 * for Ddo-Swarm's 6-state Causal Tainting Pipeline DAG.
 * Zero DOM dependencies so it can be unit-tested directly under Node.js.
 */

export const ROOT_NODE_ID = '__orchestrator__';
export const ORB_BEZEL_R = 16.5;

export function shortSha(sha) {
  return sha ? String(sha).slice(0, 8) : '—';
}

export function taintMeta(taintRole) {
  if (taintRole === 'WINNING_SPINE') {
    return { label: '胜出主干', color: 'var(--ok)', dot: 'ok' };
  }
  if (taintRole === 'TAMPER_QUARANTINED') {
    return { label: '作弊隔离', color: 'var(--err)', dot: 'err' };
  }
  if (taintRole === 'PROPAGATED_FAIL') {
    return { label: '传导污染', color: 'var(--propagated)', dot: 'propagated' };
  }
  if (taintRole === 'WINDOW_HOLD') {
    return { label: '窗口暂存', color: 'var(--hold)', dot: 'hold' };
  }
  if (taintRole === 'IN_FLIGHT') {
    return { label: '进行中', color: 'var(--accent)', dot: 'accent' };
  }
  return { label: '原始根因', color: 'var(--warn)', dot: 'warn' };
}

export function verdictLabel(v) {
  if (v === 'PASS_IMPROVED') return '指标提升';
  if (v === 'PASS') return '验收通过';
  if (v === 'METRIC_REGRESSED') return '指标退化';
  if (v === 'ASSERT_FAILED') return '断言失败';
  if (v === 'REVIEW_REJECTED') return '独立评审未过';
  if (v === 'ENV_OR_COMPILE_BROKEN') return '语法/环境错';
  if (v === 'REWARD_HACKING_SUSPECTED') return '篡改验收资产';
  return v || '—';
}

/**
 * Estimate rough horizontal pixel width of a short mixed CJK/ASCII SVG label at 12px.
 * @param {string} text
 */
function estimateLabelWidth(text) {
  let w = 0;
  for (const ch of String(text ?? '')) {
    w += ch.charCodeAt(0) > 127 ? 12.2 : 7.2;
  }
  return Math.ceil(w);
}

/**
 * Build silky bezel-to-bezel Cubic Bézier connectors (zero clumsy arrowheads):
 * - Same-row adjacent: sleek horizontal ribbon docking cleanly onto outer bezel port beads
 * - Same-row skip-column: gentle overhead Cubic Bézier arch
 * - Downward branch (`c.y > p.y`): nested parallel Cubic Bézier S-curves exiting from
 *   staggered lower-right angles on the parent's outer bezel and docking horizontally into
 *   the child's left bezel port bead, cleanly clearing the parent's status pill.
 */
function buildEdgeGeometry(p, c, branchRank = 0) {
  const r = ORB_BEZEL_R;
  const startX = p.x + r;
  const endX = c.x - r;

  if (p.y === c.y && c.col - p.col > 1) {
    const angle = -0.35;
    const sx = Number((p.x + r * Math.cos(angle)).toFixed(1));
    const sy = Number((p.y + r * Math.sin(angle)).toFixed(1));
    const ex = Number((c.x - r * Math.cos(angle)).toFixed(1));
    const ey = Number((c.y + r * Math.sin(angle)).toFixed(1));
    const archY = Math.max(16, p.y - 46);
    return {
      startX: sx,
      startY: sy,
      endX: ex,
      endY: ey,
      pathD: `M ${sx} ${sy} C ${sx + 32} ${archY}, ${ex - 32} ${archY}, ${ex} ${ey}`,
    };
  }

  if (p.y === c.y) {
    return {
      startX,
      startY: p.y,
      endX,
      endY: c.y,
      pathD: `M ${startX} ${p.y} L ${endX} ${c.y}`,
    };
  }

  // Exit along parent's lower-right bezel arc (0.28 rad -> 0.50 rad -> 0.68 rad)
  // so sibling branch curves start cleanly separated from the horizontal main rail.
  const clampedRank = Math.min(branchRank, 3);
  const angle = 0.28 + clampedRank * 0.2;
  const sx = Number((p.x + r * Math.cos(angle)).toFixed(1));
  const sy = Number((p.y + r * Math.sin(angle)).toFixed(1));
  const dx = Math.max(80, endX - sx);

  // Upper branch extends further right before turning down; lower branches turn gently earlier
  // so nested S-curves stay cleanly parallel and never cross or graze the status pill.
  const c1Ratio = Math.max(0.36, 0.58 - clampedRank * 0.09);
  const c2Ratio = Math.max(0.26, 0.44 - clampedRank * 0.07);
  const cx1 = Math.round(sx + dx * c1Ratio);
  const cx2 = Math.round(sx + dx * c2Ratio);

  return {
    startX: sx,
    startY: sy,
    endX,
    endY: c.y,
    pathD: `M ${sx} ${sy} C ${cx1} ${sy}, ${cx2} ${c.y}, ${endX} ${c.y}`,
  };
}

/**
 * Compute deterministic coordinates, orbital node metadata, bezel-to-bezel silk connectors,
 * and causal propagation arcs for a run's DAG.
 *
 * @param {Record<string, any>} run
 * @param {Array<Record<string, any>>} spans
 * @param {Record<string, any> | null} [activeStep]
 */
export function computeDagLayout(run, spans = [], activeStep = null) {
  const padX = 76;
  const padY = 62;
  const colStep = 198;
  const rowStep = 104;

  const settledSpanIds = new Set();
  const settledCallIds = new Set();
  const settledSteps = new Set();
  for (const sp of spans) {
    if (sp.spanId) settledSpanIds.add(sp.spanId);
    if (sp.callId) settledCallIds.add(sp.callId);
    if (typeof sp.stepIndex === 'number') settledSteps.add(sp.stepIndex);
  }

  const includeActive =
    Boolean(activeStep) &&
    run?.status === 'running' &&
    Boolean(activeStep.spanId) &&
    !settledSpanIds.has(activeStep.spanId) &&
    !(activeStep.callId && settledCallIds.has(activeStep.callId)) &&
    !(typeof activeStep.stepIndex === 'number' && settledSteps.has(activeStep.stepIndex));

  const combined = includeActive ? [...spans, { ...activeStep, isInFlight: true }] : [...spans];

  const pos = new Map();
  pos.set(ROOT_NODE_ID, { x: padX, y: padY, col: 0, row: 0 });

  let spineCol = 0;
  const occupiedMaxRowByCol = new Map([[0, 0]]);
  const stepIndexById = new Map();

  for (const item of combined) {
    stepIndexById.set(item.spanId, item.stepIndex);
    const pKey = item.parentSpanId && pos.has(item.parentSpanId) ? item.parentSpanId : ROOT_NODE_ID;
    const pPos = pos.get(pKey);
    const isSpine =
      item.isInFlight === true ||
      item.taintRole === 'WINNING_SPINE' ||
      (item.taintRole === 'WINDOW_HOLD' &&
        (item.onWinningSpine ||
          run?.status === 'running' ||
          (includeActive && activeStep.parentSpanId === item.spanId)));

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

    pos.set(item.spanId, {
      x: padX + col * colStep,
      y: padY + row * rowStep,
      col,
      row,
    });
  }

  let maxRowOverall = 0;
  for (const p of pos.values()) {
    if (p.row > maxRowOverall) maxRowOverall = p.row;
  }

  const nodes = [];
  const edges = [];
  const taintArcs = [];
  const branchRankByParent = new Map();
  const rightArcCountByCol = new Map();
  let bottomArcIndex = 0;

  for (const item of combined) {
    const pKey = item.parentSpanId && pos.has(item.parentSpanId) ? item.parentSpanId : ROOT_NODE_ID;
    const p = pos.get(pKey);
    const c = pos.get(item.spanId);
    const isInFlight = item.isInFlight === true || item.taintRole === 'IN_FLIGHT';
    const taintRole = isInFlight ? 'IN_FLIGHT' : item.taintRole || 'ROOT_CAUSE_FAIL';
    const tm = taintMeta(taintRole);

    const isWinning = taintRole === 'WINNING_SPINE';
    const isOnWinningPath = isWinning || (taintRole === 'WINDOW_HOLD' && Boolean(item.onWinningSpine));
    const badgeTag = item.isResumedStep ? '续跑' : item.isRecoveryStep ? '纠偏' : '';
    const sourceStepIdx =
      item.taintSourceSpanId && stepIndexById.has(item.taintSourceSpanId)
        ? stepIndexById.get(item.taintSourceSpanId)
        : null;
    const hasTaintArc =
      taintRole === 'PROPAGATED_FAIL' &&
      Boolean(item.taintSourceSpanId) &&
      item.taintSourceSpanId !== item.spanId &&
      pos.has(item.taintSourceSpanId);

    let topLabel;
    let subLabel;
    const shortAgent =
      typeof item.agentName === 'string' && item.agentName.trim()
        ? item.agentName.trim().slice(0, 10)
        : null;
    if (isInFlight) {
      const phaseShort =
        item.phase === 'reviewing'
          ? '评审中'
          : item.phase === 'evaluating'
            ? '验收中'
            : item.phase === 'deciding'
              ? '染色中'
              : '执行中';
      topLabel = `#${item.stepIndex} · ${phaseShort}`;
      subLabel = shortAgent ? `${shortAgent} · ${phaseShort}` : (item.phaseLabel || '子 Agent 执行中');
    } else {
      topLabel =
        item.metricValue != null
          ? `#${item.stepIndex} · ${item.metricValue}`
          : shortAgent
            ? `#${item.stepIndex} · ${shortAgent}`
            : `#${item.stepIndex}`;
      if (taintRole === 'TAMPER_QUARANTINED') {
        subLabel = '作弊拦截';
      } else if (taintRole === 'WINNING_SPINE') {
        subLabel =
          item.metricDelta != null
            ? `主干 ${item.metricDelta >= 0 ? '+' : ''}${item.metricDelta}`
            : shortAgent && item.metricValue != null
              ? `${shortAgent} · 保留`
              : '主干保留';
      } else if (taintRole === 'WINDOW_HOLD') {
        subLabel = item.onWinningSpine ? '暂存→主干' : '窗口暂存';
      } else if (taintRole === 'PROPAGATED_FAIL') {
        subLabel = hasTaintArc ? '传导污染' : sourceStepIdx != null ? `传导 ← #${sourceStepIdx}` : '传导污染';
      } else {
        subLabel = `根因 · ${verdictLabel(item.verdictClass)}`;
      }
    }

    const subPillW = estimateLabelWidth(subLabel) + 16;

    nodes.push({
      id: item.spanId,
      spanId: item.spanId,
      parentId: pKey,
      stepIndex: item.stepIndex,
      x: c.x,
      y: c.y,
      col: c.col,
      row: c.row,
      taintRole,
      taintSourceSpanId: item.taintSourceSpanId ?? null,
      onWinningSpine: Boolean(item.onWinningSpine),
      isInFlight,
      phase: item.phase ?? null,
      highWasteFlag: Boolean(item.highWasteFlag),
      topLabel,
      subLabel,
      subPillW,
      badgeTag,
      color: tm.color,
      cascadeDelayMs: Math.min(440, c.col * 85 + c.row * 40),
    });

    const isBranchDrop = c.y !== p.y;
    let branchRank = 0;
    if (isBranchDrop) {
      branchRank = branchRankByParent.get(pKey) ?? 0;
      branchRankByParent.set(pKey, branchRank + 1);
    }

    const geom = buildEdgeGeometry(p, c, branchRank);
    edges.push({
      key: `${pKey}->${item.spanId}`,
      fromId: pKey,
      toId: item.spanId,
      startX: geom.startX,
      startY: geom.startY,
      endX: geom.endX,
      endY: geom.endY,
      pathD: geom.pathD,
      taintRole,
      color: tm.color,
      isWinning,
      isOnWinningPath,
      isInFlight,
      isBranchDrop,
      branchRank,
      cascadeDelayMs: Math.min(400, Math.max(0, (c.col - 1) * 85 + c.row * 30)),
    });

    if (hasTaintArc) {
      const s = pos.get(item.taintSourceSpanId);
      const dx = c.x - s.x;
      const label = sourceStepIdx != null ? `同源 ← #${sourceStepIdx}` : '同源污染';
      const pillW = estimateLabelWidth(label) + 16;

      if (Math.abs(dx) < 24) {
        const lane = rightArcCountByCol.get(c.col) ?? 0;
        rightArcCountByCol.set(c.col, lane + 1);

        const sourceNode = nodes.find((n) => n.id === item.taintSourceSpanId);
        const sourceSubHalf = (sourceNode?.subPillW ?? 68) / 2;
        const sx = s.x + ORB_BEZEL_R;
        const sy = s.y + 3;
        const tx = c.x + ORB_BEZEL_R;
        const ty = c.y - 3;
        const bowX = Math.max(s.x, c.x) + Math.max(84, Math.ceil(sourceSubHalf) + 46) + lane * 34;
        const midY = (sy + ty) / 2;
        const labelX = bowX + 10 + pillW / 2;
        const labelY = midY + 4;

        taintArcs.push({
          key: `taint:${item.taintSourceSpanId}->${item.spanId}`,
          sourceId: item.taintSourceSpanId,
          targetId: item.spanId,
          orientation: 'vertical-right',
          startX: sx,
          startY: sy,
          endX: tx,
          endY: ty,
          pathD: `M ${sx} ${sy} C ${bowX} ${sy}, ${bowX} ${ty}, ${tx} ${ty}`,
          labelX,
          labelY,
          pillW,
          label,
        });
      } else {
        const sx = s.x + (dx >= 0 ? 11 : -11);
        const sy = s.y + ORB_BEZEL_R;
        const tx = c.x + (dx >= 0 ? -11 : 11);
        const ty = c.y + ORB_BEZEL_R;
        const clearFloor = Math.max(s.y, c.y, padY + maxRowOverall * rowStep) + 52 + bottomArcIndex * 28;
        bottomArcIndex += 1;
        const ctrlX = (sx + tx) / 2;
        const ctrlY = clearFloor + 24;
        const curveMidY = (sy + ty + 2 * ctrlY) / 4;
        const labelY = Math.max(clearFloor + 12, curveMidY + 14);

        taintArcs.push({
          key: `taint:${item.taintSourceSpanId}->${item.spanId}`,
          sourceId: item.taintSourceSpanId,
          targetId: item.spanId,
          orientation: 'horizontal-bottom',
          startX: sx,
          startY: sy,
          endX: tx,
          endY: ty,
          pathD: `M ${sx} ${sy} Q ${ctrlX} ${ctrlY}, ${tx} ${ty}`,
          labelX: ctrlX,
          labelY,
          pillW,
          label,
        });
      }
    }
  }

  let maxRight = padX + 54;
  let maxBottom = padY + 46;

  for (const n of nodes) {
    const topHalf = (estimateLabelWidth(n.topLabel) + (n.badgeTag ? 38 : 0)) / 2;
    const halfLabel = Math.max(topHalf, n.subPillW / 2);
    const rightBound = n.x + Math.max(40, halfLabel + 12);
    if (rightBound > maxRight) maxRight = rightBound;
    if (n.y + 48 > maxBottom) maxBottom = n.y + 48;
  }

  for (const arc of taintArcs) {
    const arcRight = arc.labelX + arc.pillW / 2 + 16;
    if (arcRight > maxRight) maxRight = arcRight;
    if (arc.labelY + 18 > maxBottom) maxBottom = arc.labelY + 18;
  }

  const width = Math.ceil(Math.max(260, maxRight + 28));
  const height = Math.ceil(Math.max(140, maxBottom + 14));

  const leadName =
    typeof run?.leadAgent?.agentName === 'string' && run.leadAgent.agentName.trim()
      ? run.leadAgent.agentName.trim()
      : null;

  return {
    runId: run?.runId ?? '',
    width,
    height,
    root: {
      id: ROOT_NODE_ID,
      x: padX,
      y: padY,
      hasLead: Boolean(leadName),
      label: leadName ?? '直连启动',
      sha: shortSha(run?.initialTreeSha),
    },
    nodes,
    edges,
    taintArcs,
  };
}

/**
 * Compute per-node and per-edge animation intents between two DAG layout snapshots.
 *
 * @param {ReturnType<typeof computeDagLayout> | null} prevLayout
 * @param {ReturnType<typeof computeDagLayout>} nextLayout
 */
export function diffDagSnapshots(prevLayout, nextLayout) {
  const nodeTransitions = new Map();
  const edgeTransitions = new Map();

  if (!prevLayout || prevLayout.runId !== nextLayout.runId) {
    for (const n of nextLayout.nodes) nodeTransitions.set(n.id, 'none');
    for (const e of nextLayout.edges) edgeTransitions.set(e.key, 'none');
    return { isRunSwitch: true, hasNewNode: false, nodeTransitions, edgeTransitions };
  }

  const prevNodes = new Map(prevLayout.nodes.map((n) => [n.id, n]));
  const prevEdges = new Map(prevLayout.edges.map((e) => [e.key, e]));
  let hasNewNode = false;

  for (const n of nextLayout.nodes) {
    const prev = prevNodes.get(n.id);
    if (!prev) {
      hasNewNode = true;
      nodeTransitions.set(n.id, 'enter');
    } else if (prev.taintRole === 'IN_FLIGHT' && n.taintRole !== 'IN_FLIGHT') {
      nodeTransitions.set(n.id, 'settle');
    } else if (prev.taintRole !== n.taintRole || prev.onWinningSpine !== n.onWinningSpine) {
      nodeTransitions.set(n.id, 'recolor');
    } else {
      nodeTransitions.set(n.id, 'none');
    }
  }

  for (const e of nextLayout.edges) {
    const prev = prevEdges.get(e.key);
    if (!prev) {
      edgeTransitions.set(e.key, 'enter');
    } else if (prev.taintRole === 'IN_FLIGHT' && e.taintRole !== 'IN_FLIGHT') {
      edgeTransitions.set(e.key, 'settle');
    } else if (prev.taintRole !== e.taintRole || prev.isWinning !== e.isWinning) {
      edgeTransitions.set(e.key, 'recolor');
    } else {
      edgeTransitions.set(e.key, 'none');
    }
  }

  return { isRunSwitch: false, hasNewNode, nodeTransitions, edgeTransitions };
}

/**
 * Compute bidirectional causal highlight closure for hover/selection.
 *
 * @param {string | null} nodeId
 * @param {ReturnType<typeof computeDagLayout> | null} layout
 */
export function computeCausalHighlightSet(nodeId, layout) {
  const nodes = new Set();
  const edges = new Set();
  const arcs = new Set();
  if (!nodeId || !layout) return { nodes, edges, arcs };

  const nodeById = new Map(layout.nodes.map((n) => [n.id, n]));

  function traceAncestors(startId) {
    let curId = startId;
    const guard = new Set();
    while (curId && !guard.has(curId)) {
      guard.add(curId);
      nodes.add(curId);
      if (curId === ROOT_NODE_ID) break;
      const curNode = nodeById.get(curId);
      if (!curNode) break;
      if (curNode.parentId) {
        edges.add(`${curNode.parentId}->${curId}`);
      }
      curId = curNode.parentId;
    }
  }

  if (nodeId === ROOT_NODE_ID) {
    nodes.add(ROOT_NODE_ID);
    return { nodes, edges, arcs };
  }

  const target = nodeById.get(nodeId);
  if (!target) return { nodes, edges, arcs };

  traceAncestors(nodeId);

  if (target.taintSourceSpanId && target.taintSourceSpanId !== nodeId && nodeById.has(target.taintSourceSpanId)) {
    traceAncestors(target.taintSourceSpanId);
    arcs.add(`taint:${target.taintSourceSpanId}->${nodeId}`);
  }

  for (const arc of layout.taintArcs) {
    if (arc.sourceId === nodeId) {
      arcs.add(arc.key);
      nodes.add(arc.targetId);
      const downNode = nodeById.get(arc.targetId);
      if (downNode?.parentId) {
        edges.add(`${downNode.parentId}->${downNode.id}`);
      }
    }
  }

  return { nodes, edges, arcs };
}
