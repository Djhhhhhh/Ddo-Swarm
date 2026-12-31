import fs from 'node:fs';
import path from 'node:path';
import { RESPONSE_CODES, createEnvelope } from '../contracts/schemas.js';

/**
 * Escape HTML special characters safely.
 * @param {unknown} value
 * @returns {string}
 */
function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Shorten a 40-char git SHA for compact display.
 * @param {string | null} sha
 * @returns {string}
 */
function shortSha(sha) {
  return sha ? sha.slice(0, 8) : '—';
}

/**
 * Color token for a branchOutcome.
 * @param {string} outcome
 */
function outcomeColor(outcome) {
  if (outcome === 'keep') return 'var(--success)';
  if (outcome === 'window_hold') return 'var(--primary)';
  if (outcome === 'quarantined') return 'var(--error)';
  return 'var(--warning)';
}

/**
 * Build an inline zero-dependency SVG evolution DAG using `parentSpanId` & `branchOutcome`.
 * @param {any} run
 * @param {any[]} spans
 * @returns {string}
 */
function buildEvolutionSvg(run, spans) {
  const colW = 148;
  const rowH = 82;
  const padX = 56;
  const padY = 52;

  /** @type {Map<string, { x: number, y: number, col: number, row: number }>} */
  const coords = new Map();
  const rootKey = '__root__';
  coords.set(rootKey, { x: padX, y: padY, col: 0, row: 0 });

  /** @type {Map<string, number>} */
  const childCounts = new Map();
  let maxCol = 0;
  let maxRow = 0;

  for (const sp of spans) {
    const pKey = sp.parentSpanId && coords.has(sp.parentSpanId) ? sp.parentSpanId : rootKey;
    const parentPos = coords.get(pKey);
    const nthChild = childCounts.get(pKey) ?? 0;
    childCounts.set(pKey, nthChild + 1);

    const col = parentPos.col + 1;
    const row = parentPos.row + nthChild;
    if (col > maxCol) maxCol = col;
    if (row > maxRow) maxRow = row;

    coords.set(sp.spanId, {
      x: padX + col * colW,
      y: padY + row * rowH,
      col,
      row,
    });
  }

  const width = Math.max(520, padX * 2 + (maxCol + 1) * colW);
  const height = Math.max(140, padY * 2 + (maxRow + 1) * rowH);

  /** @type {string[]} */
  const edges = [];
  /** @type {string[]} */
  const nodes = [];

  // Root anchor node
  nodes.push(`
    <g>
      <circle cx="${padX}" cy="${padY}" r="20" fill="var(--card)" stroke="var(--muted-foreground)" stroke-width="2" />
      <text x="${padX}" y="${padY + 4}" text-anchor="middle" font-size="12" font-weight="600" fill="var(--foreground)">Init</text>
      <text x="${padX}" y="${padY + 34}" text-anchor="middle" font-size="12" font-family="monospace" fill="var(--muted-foreground)">${esc(shortSha(run.initialTreeSha))}</text>
    </g>
  `);

  for (const sp of spans) {
    const pKey = sp.parentSpanId && coords.has(sp.parentSpanId) ? sp.parentSpanId : rootKey;
    const p = coords.get(pKey);
    const c = coords.get(sp.spanId);
    const color = outcomeColor(sp.branchOutcome);
    const dashed = sp.branchOutcome === 'keep' ? '' : 'stroke-dasharray="4 3"';

    const midX = (p.x + c.x) / 2;
    edges.push(
      `<path d="M ${p.x + 22} ${p.y} C ${midX} ${p.y}, ${midX} ${c.y}, ${c.x - 22} ${c.y}" fill="none" stroke="${color}" stroke-width="2" ${dashed} />`
    );

    const metricLabel =
      sp.metricValue !== null && sp.metricValue !== undefined ? ` · ${sp.metricValue}` : '';
    nodes.push(`
      <g>
        <circle cx="${c.x}" cy="${c.y}" r="20" fill="var(--card)" stroke="${color}" stroke-width="2.2" ${dashed} />
        <text x="${c.x}" y="${c.y + 4}" text-anchor="middle" font-size="12" font-weight="600" fill="${color}">#${sp.stepIndex}</text>
        <text x="${c.x}" y="${c.y + 34}" text-anchor="middle" font-size="12" fill="var(--foreground)">${esc(sp.branchOutcome)}${esc(metricLabel)}</text>
      </g>
    `);
  }

  return `<svg viewBox="0 0 ${width} ${height}" width="100%" style="min-width:${Math.min(width, 640)}px;height:auto;" role="img" aria-label="Evolution DAG">${edges.join('')}${nodes.join('')}</svg>`;
}

/**
 * Build an inline metric climbing line chart when numeric metrics are present.
 * @param {any} run
 * @param {any[]} spans
 * @returns {string}
 */
function buildMetricChartSvg(run, spans) {
  const pts = spans.filter(
    (s) => typeof s.metricValue === 'number' && Number.isFinite(s.metricValue)
  );
  if (pts.length === 0) return '';

  const width = 760;
  const height = 190;
  const padL = 56;
  const padR = 24;
  const padT = 24;
  const padB = 34;

  const vals = pts.map((p) => p.metricValue);
  let minV = Math.min(...vals);
  let maxV = Math.max(...vals);
  if (minV === maxV) {
    minV -= 1;
    maxV += 1;
  }

  const xOf = (idx) =>
    pts.length === 1
      ? (padL + width - padR) / 2
      : padL + (idx / (pts.length - 1)) * (width - padL - padR);
  const yOf = (val) =>
    padT + ((maxV - val) / (maxV - minV)) * (height - padT - padB);

  const polylinePts = pts.map((p, i) => `${xOf(i).toFixed(1)},${yOf(p.metricValue).toFixed(1)}`).join(' ');
  const dots = pts
    .map((p, i) => {
      const cx = xOf(i).toFixed(1);
      const cy = yOf(p.metricValue).toFixed(1);
      const col = outcomeColor(p.branchOutcome);
      return `<circle cx="${cx}" cy="${cy}" r="5" fill="${col}" /><text x="${cx}" y="${(Number(cy) - 10).toFixed(1)}" text-anchor="middle" font-size="12" font-family="monospace" fill="var(--foreground)">${p.metricValue}</text><text x="${cx}" y="${height - 10}" text-anchor="middle" font-size="12" fill="var(--muted-foreground)">#${p.stepIndex}</text>`;
    })
    .join('');

  return `
    <section class="sec">
      <h2>指标演化曲线（${esc(run.metricName ?? 'metric')} · ${esc(run.metricDirection ?? '')}）</h2>
      <div class="scroll">
        <svg viewBox="0 0 ${width} ${height}" width="100%" style="max-width:760px;height:auto;" role="img" aria-label="Metric Chart">
          <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${height - padB}" stroke="var(--border)" />
          <line x1="${padL}" y1="${height - padB}" x2="${width - padR}" y2="${height - padB}" stroke="var(--border)" />
          <polyline points="${polylinePts}" fill="none" stroke="var(--primary)" stroke-width="2" />
          ${dots}
        </svg>
      </div>
    </section>
  `;
}

/**
 * Render a zero-dependency standalone offline HTML report for a run and its spans.
 * @param {any} run
 * @param {any[]} spans
 * @returns {string}
 */
export function renderRunReportHtml(run, spans) {
  const rowsHtml = spans
    .map(
      (s) => `
      <tr>
        <td class="mono">${esc(s.spanId)}</td>
        <td class="mono">${esc(s.parentSpanId ?? '—')}</td>
        <td class="mono">#${s.stepIndex}</td>
        <td class="mono">${esc(s.flowId)}</td>
        <td class="mono">${esc(shortSha(s.preTreeSha))} → ${esc(shortSha(s.postTreeSha))}</td>
        <td class="mono" style="color:${outcomeColor(s.branchOutcome)};font-weight:600;">${esc(s.branchOutcome)}</td>
        <td class="mono">${esc(s.verdictClass)}</td>
        <td class="mono">${s.metricValue !== null && s.metricValue !== undefined ? esc(s.metricValue) : '—'}${s.metricDelta !== null && s.metricDelta !== undefined ? ` (${s.metricDelta >= 0 ? '+' : ''}${s.metricDelta})` : ''}</td>
        <td class="mono">${s.durationMs}ms</td>
        <td>${esc(s.summary ?? '—')}</td>
      </tr>`
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Ddo-Swarm Report · ${esc(run.runId)}</title>
  <style>
    :root {
      color-scheme: light dark;
      --background: #f8fafc; --card: #ffffff; --border: #cbd5e1;
      --foreground: #0f172a; --muted-foreground: #475569;
      --primary: #2563eb; --success: #059669; --warning: #d97706; --error: #dc2626;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --background: #0b1120; --card: #162033; --border: #334155;
        --foreground: #f1f5f9; --muted-foreground: #94a3b8;
        --primary: #60a5fa; --success: #34d399; --warning: #fbbf24; --error: #f87171;
      }
    }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; font-size: 14px; line-height: 1.6; background: var(--background); color: var(--foreground); }
    main { max-width: 1080px; margin: 0 auto; padding: 28px 20px 48px; }
    header { border-bottom: 1px solid var(--border); padding-bottom: 18px; margin-bottom: 28px; }
    h1 { font-size: 22px; margin: 0 0 8px; }
    h2 { font-size: 16px; margin: 0 0 12px; }
    .meta { color: var(--muted-foreground); font-size: 12px; display: flex; flex-wrap: wrap; gap: 14px; }
    .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 14px; margin-top: 16px; }
    .kpi { border-left: 2px solid var(--primary); padding-left: 10px; }
    .kpi-label { font-size: 12px; color: var(--muted-foreground); }
    .kpi-val { font-size: 16px; font-weight: 600; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .sec { margin-bottom: 32px; padding-bottom: 24px; border-bottom: 1px solid var(--border); }
    .scroll { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; text-align: left; }
    th, td { padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { color: var(--muted-foreground); font-weight: 600; white-space: nowrap; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; white-space: nowrap; }
  </style>
</head>
<body>
  <main>
    <header>
      <h1>Ddo-Swarm 离线复盘报告 · <span class="mono">${esc(run.runId)}</span></h1>
      <div class="meta">
        <span>仓库：<span class="mono">${esc(run.cwd)}</span></span>
        <span>策略：<span class="mono">${esc(run.strategyMode)}</span></span>
        <span>状态：<span class="mono">${esc(run.status)} (${esc(run.stopReason ?? '—')})</span></span>
        <span>初始/最优树：<span class="mono">${esc(shortSha(run.initialTreeSha))} → ${esc(shortSha(run.bestTreeSha))}</span></span>
      </div>
      <div class="kpis">
        <div class="kpi"><div class="kpi-label">总步数</div><div class="kpi-val">${run.totalSteps}</div></div>
        <div class="kpi"><div class="kpi-label">Keep / Reset</div><div class="kpi-val">${run.keptCount} / ${run.resetCount}</div></div>
        <div class="kpi"><div class="kpi-label">浪费率 (Waste)</div><div class="kpi-val">${(run.wasteRatio * 100).toFixed(1)}%</div></div>
        <div class="kpi"><div class="kpi-label">最优指标</div><div class="kpi-val">${run.bestMetric !== null && run.bestMetric !== undefined ? esc(run.bestMetric) : '—'}</div></div>
      </div>
    </header>

    <section class="sec">
      <h2>演化染色 DAG（<span class="mono">parent_span_id</span> 树投影）</h2>
      <div class="scroll">${buildEvolutionSvg(run, spans)}</div>
    </section>

    ${buildMetricChartSvg(run, spans)}

    <section class="sec" style="border-bottom:none;">
      <h2>单步轨迹明细（<span class="mono">operator_spans</span>）</h2>
      <div class="scroll">
        <table>
          <thead>
            <tr>
              <th>Span</th><th>Parent</th><th>Step</th><th>Flow</th>
              <th>Pre → Post SHA</th><th>Outcome</th><th>Verdict</th>
              <th>Metric (Δ)</th><th>Duration</th><th>Summary</th>
            </tr>
          </thead>
          <tbody>${rowsHtml || '<tr><td colspan="10">无步骤记录</td></tr>'}</tbody>
        </table>
      </div>
    </section>
  </main>
</body>
</html>
`;
}

/**
 * Write a standalone offline HTML report to disk and return a standard 5-digit ResponseEnvelope.
 * @param {any} run
 * @param {any[]} spans
 * @param {string} outPath
 * @returns {import('../contracts/schemas.js').ResponseEnvelope}
 */
export function writeRunReportHtml(run, spans, outPath) {
  const absOut = path.resolve(outPath);
  try {
    const html = renderRunReportHtml(run, spans);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, html, 'utf8');
    return createEnvelope(RESPONSE_CODES.OK, 'ok', {
      runId: run.runId,
      reportPath: absOut,
      spanCount: spans.length,
      bytes: Buffer.byteLength(html, 'utf8'),
    });
  } catch (err) {
    return createEnvelope(RESPONSE_CODES.INTERNAL_ERROR, 'failed to export HTML report', {
      runId: run?.runId ?? null,
      reportPath: absOut,
      reason: err instanceof Error ? err.message : String(err),
    });
  }
}
