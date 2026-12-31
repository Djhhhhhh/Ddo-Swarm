import {
  ORB_BEZEL_R,
  ROOT_NODE_ID,
  computeCausalHighlightSet,
  computeDagLayout,
  diffDagSnapshots,
} from './dag-model.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== null && v !== undefined) el.setAttribute(k, String(v));
  }
  return el;
}

function setAttrs(el, attrs) {
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined) el.removeAttribute(k);
    else el.setAttribute(k, String(v));
  }
}

/**
 * Smooth radial ambient halo gradient (zero harsh Gaussian glare, rich dimensional depth).
 */
function buildAuraGradient(id, cssVarColor, coreOpacity = 0.24) {
  const grad = svgEl('radialGradient', { id, cx: '50%', cy: '50%', r: '50%' });
  grad.appendChild(svgEl('stop', { offset: '0%', 'stop-color': cssVarColor, 'stop-opacity': coreOpacity }));
  grad.appendChild(svgEl('stop', { offset: '55%', 'stop-color': cssVarColor, 'stop-opacity': coreOpacity * 0.34 }));
  grad.appendChild(svgEl('stop', { offset: '100%', 'stop-color': cssVarColor, 'stop-opacity': 0 }));
  return grad;
}

/**
 * Subtle top-to-bottom sheen gradient for tactile circular orbs.
 */
function buildOrbGradient(id, topColor, botColor) {
  const grad = svgEl('linearGradient', { id, x1: '0%', y1: '0%', x2: '0%', y2: '100%' });
  grad.appendChild(svgEl('stop', { offset: '0%', 'stop-color': topColor }));
  grad.appendChild(svgEl('stop', { offset: '100%', 'stop-color': botColor }));
  return grad;
}

/**
 * Directional edge gradient using `userSpaceOnUse` so perfectly horizontal lines
 * render reliably across Chrome/Safari/Firefox without vanishing.
 */
function buildUserSpaceEdgeGradient(id, edge) {
  const grad = svgEl('linearGradient', {
    id,
    gradientUnits: 'userSpaceOnUse',
    x1: edge.startX,
    y1: edge.startY,
    x2: edge.endX,
    y2: edge.endY,
  });
  grad.appendChild(svgEl('stop', { offset: '0%', 'stop-color': edge.color, 'stop-opacity': 0.26 }));
  grad.appendChild(svgEl('stop', { offset: '55%', 'stop-color': edge.color, 'stop-opacity': 0.66 }));
  grad.appendChild(svgEl('stop', { offset: '100%', 'stop-color': edge.color, 'stop-opacity': 0.96 }));
  return grad;
}

function safeGradId(edgeKey) {
  return `eg-${String(edgeKey).replace(/[^A-Za-z0-9_-]/g, '_')}`;
}

/**
 * Multi-layered circular orbital node anatomy (no rectangular cards, no plain flat dots):
 * radial ambient aura -> precision outer orbital bezel (r=16.5) -> glass/gradient orb core (r=12) ->
 * inner specular rim -> crisp geometric role emblem.
 */
function appendOrbGlyph(group, node, isLatestWinner) {
  const { x, y, taintRole, phase } = node;
  const bezelR = ORB_BEZEL_R;

  if (taintRole === 'WINNING_SPINE') {
    group.appendChild(
      svgEl('circle', {
        cx: x,
        cy: y,
        r: isLatestWinner ? 30 : 25,
        fill: 'url(#aura-ok)',
        class: isLatestWinner ? 'dag-aura-gentle' : 'dag-aura-static',
      })
    );
    // Precision outer orbital bezel
    group.appendChild(
      svgEl('circle', {
        class: 'dag-bezel',
        cx: x,
        cy: y,
        r: bezelR,
        fill: 'var(--ok)',
        'fill-opacity': 0.06,
        stroke: 'var(--ok)',
        'stroke-opacity': 0.36,
        'stroke-width': 1.1,
      })
    );
    // Dimensional emerald orb core
    group.appendChild(
      svgEl('circle', {
        cx: x,
        cy: y,
        r: 11.8,
        fill: 'url(#orb-ok)',
        class: 'dag-core',
      })
    );
    // Subtle top specular highlight ring
    group.appendChild(
      svgEl('circle', {
        cx: x,
        cy: y,
        r: 10.6,
        fill: 'none',
        stroke: '#ffffff',
        'stroke-opacity': 0.26,
        'stroke-width': 0.9,
      })
    );
    group.appendChild(
      svgEl('path', {
        d: `M ${x - 4.4} ${y + 0.3} L ${x - 1.2} ${y + 3.5} L ${x + 4.9} ${y - 3.2}`,
        fill: 'none',
        stroke: 'var(--bg)',
        'stroke-width': 2.2,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      })
    );
    return;
  }

  if (taintRole === 'IN_FLIGHT') {
    group.appendChild(
      svgEl('circle', {
        cx: x,
        cy: y,
        r: 30,
        fill: 'url(#aura-accent)',
        class: 'dag-aura-gentle',
      })
    );
    group.appendChild(
      svgEl('circle', {
        class: 'dag-bezel',
        cx: x,
        cy: y,
        r: bezelR,
        fill: 'var(--accent)',
        'fill-opacity': 0.06,
        stroke: 'var(--accent)',
        'stroke-opacity': 0.35,
        'stroke-width': 1.1,
      })
    );
    if (phase === 'evaluating') {
      group.appendChild(
        svgEl('circle', {
          cx: x,
          cy: y,
          r: bezelR,
          fill: 'none',
          stroke: 'var(--accent)',
          'stroke-width': 2,
          'stroke-dasharray': '18 44',
          'stroke-linecap': 'round',
          class: 'dag-spin-fast',
        })
      );
    } else {
      group.appendChild(
        svgEl('circle', {
          cx: x,
          cy: y,
          r: 13.5,
          fill: 'none',
          stroke: 'var(--accent)',
          'stroke-width': 1.6,
          class: 'dag-pulse-ring',
        })
      );
    }
    group.appendChild(
      svgEl('circle', {
        cx: x,
        cy: y,
        r: 11.6,
        fill: 'url(#orb-glass)',
        stroke: 'var(--accent)',
        'stroke-width': 1.8,
        'stroke-dasharray': phase === 'deciding' ? '4 2.2' : null,
        class: 'dag-core',
      })
    );
    group.appendChild(svgEl('circle', { cx: x, cy: y, r: 4, fill: 'var(--accent)' }));
    return;
  }

  if (taintRole === 'WINDOW_HOLD') {
    group.appendChild(
      svgEl('circle', { cx: x, cy: y, r: 25, fill: 'url(#aura-hold)', class: 'dag-aura-static' })
    );
    group.appendChild(
      svgEl('circle', {
        class: 'dag-bezel',
        cx: x,
        cy: y,
        r: bezelR,
        fill: 'var(--hold)',
        'fill-opacity': 0.05,
        stroke: 'var(--hold)',
        'stroke-opacity': 0.45,
        'stroke-width': 1.15,
        'stroke-dasharray': '16 8',
      })
    );
    group.appendChild(
      svgEl('circle', {
        cx: x,
        cy: y,
        r: 11.6,
        fill: 'url(#orb-glass)',
        stroke: 'var(--hold)',
        'stroke-width': 1.8,
        class: 'dag-core',
      })
    );
    group.appendChild(svgEl('circle', { cx: x - 3.2, cy: y, r: 2.2, fill: 'var(--hold)' }));
    group.appendChild(
      svgEl('circle', { cx: x + 3.2, cy: y, r: 2.2, fill: 'var(--hold)', 'fill-opacity': 0.55 })
    );
    return;
  }

  if (taintRole === 'TAMPER_QUARANTINED') {
    group.appendChild(
      svgEl('circle', { cx: x, cy: y, r: 26, fill: 'url(#aura-err)', class: 'dag-aura-static' })
    );
    // Octagonal alert bezel breaks circular monotony immediately for tamper quarantine
    const oct = (rad) => {
      const k = rad * 0.414;
      return [
        `${x - k},${y - rad}`,
        `${x + k},${y - rad}`,
        `${x + rad},${y - k}`,
        `${x + rad},${y + k}`,
        `${x + k},${y + rad}`,
        `${x - k},${y + rad}`,
        `${x - rad},${y + k}`,
        `${x - rad},${y - k}`,
      ].join(' ');
    };
    group.appendChild(
      svgEl('polygon', {
        class: 'dag-bezel',
        points: oct(bezelR),
        fill: 'var(--err)',
        'fill-opacity': 0.06,
        stroke: 'var(--err)',
        'stroke-opacity': 0.42,
        'stroke-width': 1.1,
      })
    );
    group.appendChild(
      svgEl('polygon', {
        points: oct(11.8),
        fill: 'url(#orb-glass)',
        stroke: 'var(--err)',
        'stroke-width': 1.9,
        class: 'dag-core',
      })
    );
    group.appendChild(
      svgEl('line', {
        x1: x - 3.8,
        y1: y - 3.8,
        x2: x + 3.8,
        y2: y + 3.8,
        stroke: 'var(--err)',
        'stroke-width': 2,
        'stroke-linecap': 'round',
      })
    );
    group.appendChild(
      svgEl('line', {
        x1: x + 3.8,
        y1: y - 3.8,
        x2: x - 3.8,
        y2: y + 3.8,
        stroke: 'var(--err)',
        'stroke-width': 2,
        'stroke-linecap': 'round',
      })
    );
    return;
  }

  if (taintRole === 'PROPAGATED_FAIL') {
    group.appendChild(
      svgEl('circle', { cx: x, cy: y, r: 26, fill: 'url(#aura-prop)', class: 'dag-aura-static' })
    );
    group.appendChild(
      svgEl('circle', {
        class: 'dag-bezel',
        cx: x,
        cy: y,
        r: bezelR,
        fill: 'var(--propagated)',
        'fill-opacity': 0.06,
        stroke: 'var(--propagated)',
        'stroke-opacity': 0.48,
        'stroke-width': 1.15,
        'stroke-dasharray': '3 3.5',
      })
    );
    group.appendChild(
      svgEl('circle', {
        cx: x,
        cy: y,
        r: 11.6,
        fill: 'url(#orb-glass)',
        stroke: 'var(--propagated)',
        'stroke-width': 1.75,
        class: 'dag-core',
      })
    );
    group.appendChild(
      svgEl('circle', {
        cx: x - 2.9,
        cy: y,
        r: 3.1,
        fill: 'none',
        stroke: 'var(--propagated)',
        'stroke-width': 1.7,
      })
    );
    group.appendChild(
      svgEl('circle', {
        cx: x + 2.9,
        cy: y,
        r: 3.1,
        fill: 'none',
        stroke: 'var(--propagated)',
        'stroke-width': 1.7,
      })
    );
    return;
  }

  // ROOT_CAUSE_FAIL — amber orbital dial with crisp inner alert emblem
  group.appendChild(
    svgEl('circle', { cx: x, cy: y, r: 26, fill: 'url(#aura-warn)', class: 'dag-aura-static' })
  );
  group.appendChild(
    svgEl('circle', {
      class: 'dag-bezel',
      cx: x,
      cy: y,
      r: bezelR,
      fill: 'var(--warn)',
      'fill-opacity': 0.06,
      stroke: 'var(--warn)',
      'stroke-opacity': 0.38,
      'stroke-width': 1.1,
    })
  );
  group.appendChild(
    svgEl('circle', {
      cx: x,
      cy: y,
      r: 11.6,
      fill: 'url(#orb-glass)',
      stroke: 'var(--warn)',
      'stroke-width': 1.9,
      class: 'dag-core',
    })
  );
  group.appendChild(
    svgEl('line', {
      x1: x,
      y1: y - 4.7,
      x2: x,
      y2: y + 1.2,
      stroke: 'var(--warn)',
      'stroke-width': 2.1,
      'stroke-linecap': 'round',
    })
  );
  group.appendChild(svgEl('circle', { cx: x, cy: y + 4.8, r: 1.45, fill: 'var(--warn)' }));
}

function triggerEdgeDraw(pathEl, delayMs = 0) {
  try {
    const len = Math.ceil(pathEl.getTotalLength());
    if (Number.isFinite(len) && len > 0) {
      pathEl.style.setProperty('--edge-len', String(len));
      pathEl.style.setProperty('--edge-delay', `${delayMs}ms`);
      pathEl.classList.remove('dag-edge-draw');
      void pathEl.getBoundingClientRect();
      pathEl.classList.add('dag-edge-draw');
      pathEl.addEventListener(
        'animationend',
        () => {
          pathEl.classList.remove('dag-edge-draw');
          pathEl.style.removeProperty('--edge-len');
          pathEl.style.removeProperty('--edge-delay');
        },
        { once: true }
      );
    }
  } catch {
    // Graceful fallback in non-layout environments.
  }
}

function triggerNodeReveal(el, delayMs = 0) {
  el.style.setProperty('--node-delay', `${delayMs}ms`);
  el.classList.remove('dag-node-reveal');
  void el.getBoundingClientRect();
  el.classList.add('dag-node-reveal');
  el.addEventListener(
    'animationend',
    () => {
      el.classList.remove('dag-node-reveal');
      el.style.removeProperty('--node-delay');
    },
    { once: true }
  );
}

/**
 * Create a persistent keyed SVG controller for the Causal Tainting Pipeline DAG.
 * Multi-layered circular orbital nodes + arrowless gradient silk curves + bezel docking beads.
 * Resting settled paths stay calm; directional flow activates strictly for live IN_FLIGHT steps
 * and on-hover full causal lineage tracing.
 *
 * @param {HTMLElement} wrapEl
 * @param {{ onSelectSpan?: (spanId: string) => void }} [opts]
 */
export function createDagController(wrapEl, opts = {}) {
  const onSelectSpan = typeof opts.onSelectSpan === 'function' ? opts.onSelectSpan : () => {};

  const svg = svgEl('svg', {
    role: 'img',
    'aria-label': 'Pipeline 因果染色 DAG',
    class: 'dag-svg',
  });
  const defs = svgEl('defs');
  defs.appendChild(buildAuraGradient('aura-ok', 'var(--ok)', 0.24));
  defs.appendChild(buildAuraGradient('aura-accent', 'var(--accent)', 0.22));
  defs.appendChild(buildAuraGradient('aura-warn', 'var(--warn)', 0.22));
  defs.appendChild(buildAuraGradient('aura-prop', 'var(--propagated)', 0.22));
  defs.appendChild(buildAuraGradient('aura-err', 'var(--err)', 0.22));
  defs.appendChild(buildAuraGradient('aura-hold', 'var(--hold)', 0.22));
  defs.appendChild(buildOrbGradient('orb-glass', 'var(--node-surface-top)', 'var(--node-surface-bot)'));
  defs.appendChild(buildOrbGradient('orb-ok', 'var(--ok-wave)', 'var(--ok)'));

  const edgeGradsGroup = svgEl('g', { class: 'dag-edge-grads' });
  defs.appendChild(edgeGradsGroup);
  svg.appendChild(defs);

  const glowLayer = svgEl('g', { class: 'dag-layer-glow' });
  const edgesLayer = svgEl('g', { class: 'dag-layer-edges' });
  const traceLayer = svgEl('g', { class: 'dag-layer-trace' });
  const arcsLayer = svgEl('g', { class: 'dag-layer-arcs' });
  const nodesLayer = svgEl('g', { class: 'dag-layer-nodes' });
  const portsLayer = svgEl('g', { class: 'dag-layer-ports' });
  svg.appendChild(glowLayer);
  svg.appendChild(edgesLayer);
  svg.appendChild(traceLayer);
  svg.appendChild(arcsLayer);
  svg.appendChild(nodesLayer);
  svg.appendChild(portsLayer);

  wrapEl.innerHTML = '';
  wrapEl.appendChild(svg);

  let currentLayout = null;
  let hoveredNodeId = null;
  let selectedSpanId = null;

  /** @type {Map<string, SVGPathElement>} */
  const glowEls = new Map();
  /** @type {Map<string, SVGPathElement>} */
  const edgeEls = new Map();
  /** @type {Map<string, SVGPathElement>} */
  const traceEls = new Map();
  /** @type {Map<string, SVGGElement>} */
  const portEls = new Map();
  /** @type {Map<string, SVGGElement>} */
  const arcEls = new Map();
  /** @type {Map<string, SVGGElement>} */
  const nodeEls = new Map();
  /** @type {Map<string, string>} */
  const nodeRenderKeys = new Map();
  /** @type {SVGGElement | null} */
  let rootNodeEl = null;

  function applyCausalState() {
    const activeFocusId = hoveredNodeId;
    if (!activeFocusId || !currentLayout) {
      svg.classList.remove('dag-dimmed');
      if (rootNodeEl) rootNodeEl.classList.remove('is-causal', 'is-active');
      for (const [id, el] of nodeEls.entries()) {
        el.classList.remove('is-causal', 'is-active');
        el.classList.toggle('selected', id === selectedSpanId);
      }
      for (const el of glowEls.values()) el.classList.remove('is-causal');
      for (const el of edgeEls.values()) el.classList.remove('is-causal');
      for (const el of traceEls.values()) el.classList.remove('is-causal');
      for (const el of portEls.values()) el.classList.remove('is-causal');
      for (const el of arcEls.values()) el.classList.remove('is-causal');
      return;
    }

    const closure = computeCausalHighlightSet(activeFocusId, currentLayout);
    svg.classList.add('dag-dimmed');
    if (rootNodeEl) {
      rootNodeEl.classList.toggle('is-causal', closure.nodes.has(ROOT_NODE_ID));
      rootNodeEl.classList.toggle('is-active', activeFocusId === ROOT_NODE_ID);
    }
    for (const [id, el] of nodeEls.entries()) {
      el.classList.toggle('is-causal', closure.nodes.has(id));
      el.classList.toggle('is-active', id === activeFocusId);
      el.classList.toggle('selected', id === selectedSpanId);
    }
    for (const [key, el] of glowEls.entries()) {
      el.classList.toggle('is-causal', closure.edges.has(key));
    }
    for (const [key, el] of edgeEls.entries()) {
      el.classList.toggle('is-causal', closure.edges.has(key));
    }
    for (const [key, el] of traceEls.entries()) {
      el.classList.toggle('is-causal', closure.edges.has(key));
    }
    for (const [key, el] of portEls.entries()) {
      el.classList.toggle('is-causal', closure.edges.has(key));
    }
    for (const [key, el] of arcEls.entries()) {
      el.classList.toggle('is-causal', closure.arcs.has(key));
    }
  }

  function ensureRootNode(root, animateIn) {
    if (!rootNodeEl) {
      const g = svgEl('g', { class: 'dag-node-g dag-root-g', 'data-node-id': ROOT_NODE_ID });
      const { x, y } = root;
      const r = ORB_BEZEL_R;

      g.appendChild(svgEl('circle', { cx: x, cy: y, r: 26, fill: 'url(#aura-accent)', class: 'dag-aura-static' }));
      g.appendChild(
        svgEl('circle', {
          class: 'node-ring',
          cx: x,
          cy: y,
          r: r + 3.5,
          fill: 'none',
          stroke: 'var(--accent)',
          'stroke-width': 1.5,
        })
      );
      // Mission-control origin bezel with 4 subtle cardinal ticks
      g.appendChild(
        svgEl('circle', {
          class: 'dag-bezel',
          cx: x,
          cy: y,
          r,
          fill: 'var(--accent)',
          'fill-opacity': 0.06,
          stroke: 'var(--accent)',
          'stroke-opacity': 0.4,
          'stroke-width': 1.15,
        })
      );
      for (const [dx, dy] of [[0, -1], [0, 1], [-1, 0], [1, 0]]) {
        g.appendChild(
          svgEl('line', {
            x1: x + dx * (r - 2.2),
            y1: y + dy * (r - 2.2),
            x2: x + dx * (r + 1.8),
            y2: y + dy * (r + 1.8),
            stroke: 'var(--accent)',
            'stroke-opacity': 0.55,
            'stroke-width': 1.2,
            'stroke-linecap': 'round',
          })
        );
      }
      g.appendChild(
        svgEl('circle', {
          cx: x,
          cy: y,
          r: 11.4,
          fill: 'url(#orb-glass)',
          stroke: 'var(--accent)',
          'stroke-width': 1.8,
        })
      );
      g.appendChild(svgEl('circle', { cx: x, cy: y, r: 4, fill: 'var(--accent)' }));

      const titleTxt = svgEl('text', {
        x,
        y: y - 25,
        'text-anchor': 'middle',
        'font-size': 12,
        'font-weight': 600,
        fill: 'var(--fg)',
      });
      titleTxt.textContent = '主流程';
      g.appendChild(titleTxt);

      // Subtle SHA micro-pill below root orb
      const shaW = 72;
      g.appendChild(
        svgEl('rect', {
          x: x - shaW / 2,
          y: y + 23,
          width: shaW,
          height: 18,
          rx: 9,
          ry: 9,
          fill: 'var(--accent)',
          'fill-opacity': 0.08,
          stroke: 'var(--accent)',
          'stroke-opacity': 0.22,
          'stroke-width': 0.9,
        })
      );
      const shaTxt = svgEl('text', {
        class: 'dag-root-sha',
        x,
        y: y + 36,
        'text-anchor': 'middle',
        'font-size': 11,
        'font-family': 'monospace',
        fill: 'var(--fg-muted)',
      });
      shaTxt.textContent = root.sha;
      g.appendChild(shaTxt);

      g.appendChild(svgEl('circle', { cx: x, cy: y, r: 28, fill: 'transparent' }));
      g.addEventListener('mouseenter', () => {
        hoveredNodeId = ROOT_NODE_ID;
        applyCausalState();
      });
      g.addEventListener('mouseleave', () => {
        if (hoveredNodeId === ROOT_NODE_ID) hoveredNodeId = null;
        applyCausalState();
      });
      nodesLayer.appendChild(g);
      rootNodeEl = g;
      if (animateIn) triggerNodeReveal(g, 0);
    } else {
      const shaTxt = rootNodeEl.querySelector('.dag-root-sha');
      if (shaTxt && shaTxt.textContent !== root.sha) {
        shaTxt.textContent = root.sha;
      }
    }
  }

  function renderNodeContent(g, node, transition, isLatestWinner) {
    g.textContent = '';

    // Focus / selection outer ring
    g.appendChild(
      svgEl('circle', {
        class: 'node-ring',
        cx: node.x,
        cy: node.y,
        r: ORB_BEZEL_R + 3.5,
        fill: 'none',
        stroke: node.color,
        'stroke-width': 1.5,
      })
    );

    if (transition === 'settle' || transition === 'recolor') {
      const burst = svgEl('circle', {
        class: 'dag-settle-burst',
        cx: node.x,
        cy: node.y,
        r: ORB_BEZEL_R,
        fill: 'none',
        stroke: node.color,
        'stroke-width': 2,
      });
      burst.addEventListener('animationend', () => burst.remove(), { once: true });
      g.appendChild(burst);
    }

    if (node.highWasteFlag) {
      g.appendChild(
        svgEl('circle', {
          cx: node.x + ORB_BEZEL_R * 0.72,
          cy: node.y - ORB_BEZEL_R * 0.72,
          r: 3.2,
          fill: 'var(--warn)',
          stroke: 'var(--bg)',
          'stroke-width': 1.3,
        })
      );
    }

    appendOrbGlyph(g, node, isLatestWinner);

    // Top step & metric label (+ subtle micro-tag pill for 续跑 / 纠偏)
    const topY = node.y - 25;
    if (node.badgeTag) {
      const topTxt = svgEl('text', {
        x: node.x - 16,
        y: topY,
        'text-anchor': 'middle',
        'font-size': 12,
        'font-weight': 600,
        fill: node.isInFlight ? 'var(--accent)' : 'var(--fg)',
        class: 'dag-label-top',
      });
      topTxt.textContent = node.topLabel;
      g.appendChild(topTxt);

      const badgeW = 30;
      const bx = node.x + 24;
      g.appendChild(
        svgEl('rect', {
          x: bx,
          y: topY - 11.5,
          width: badgeW,
          height: 15,
          rx: 5,
          ry: 5,
          fill: node.color,
          'fill-opacity': 0.14,
          stroke: node.color,
          'stroke-opacity': 0.3,
          'stroke-width': 0.8,
        })
      );
      const bTxt = svgEl('text', {
        x: bx + badgeW / 2,
        y: topY - 0.5,
        'text-anchor': 'middle',
        'font-size': 10,
        'font-weight': 600,
        fill: node.color,
      });
      bTxt.textContent = node.badgeTag;
      g.appendChild(bTxt);
    } else {
      const topTxt = svgEl('text', {
        x: node.x,
        y: topY,
        'text-anchor': 'middle',
        'font-size': 12,
        'font-weight': 600,
        fill: node.isInFlight ? 'var(--accent)' : 'var(--fg)',
        class: 'dag-label-top',
      });
      topTxt.textContent = node.topLabel;
      g.appendChild(topTxt);
    }

    // Sleek micro-pill status tag underneath the circular orb (elevates beyond bare text)
    const pillW = node.subPillW;
    g.appendChild(
      svgEl('rect', {
        class: 'dag-sub-pill',
        x: node.x - pillW / 2,
        y: node.y + 23,
        width: pillW,
        height: 19,
        rx: 9.5,
        ry: 9.5,
        fill: node.color,
        'fill-opacity': 0.09,
        stroke: node.color,
        'stroke-opacity': 0.24,
        'stroke-width': 0.9,
      })
    );
    const subTxt = svgEl('text', {
      x: node.x,
      y: node.y + 36.5,
      'text-anchor': 'middle',
      'font-size': 11.5,
      'font-weight': 500,
      fill: node.color,
      class: 'dag-label-sub',
    });
    subTxt.textContent = node.subLabel;
    g.appendChild(subTxt);

    // Static transparent hit target for rock-solid hover/click stability
    g.appendChild(svgEl('circle', { cx: node.x, cy: node.y, r: 28, fill: 'transparent' }));
  }

  function update(run, spans, activeStep = null, focusSpanId = selectedSpanId) {
    const prevLayout = currentLayout;
    const nextLayout = computeDagLayout(run, spans, activeStep);
    const diff = diffDagSnapshots(prevLayout, nextLayout);

    let latestWinnerId = null;
    for (let i = nextLayout.nodes.length - 1; i >= 0; i -= 1) {
      if (nextLayout.nodes[i].taintRole === 'WINNING_SPINE') {
        latestWinnerId = nextLayout.nodes[i].id;
        break;
      }
    }

    const wasNearRightEdge =
      wrapEl.scrollWidth <= wrapEl.clientWidth + 8 ||
      wrapEl.scrollLeft + wrapEl.clientWidth >= wrapEl.scrollWidth - 56;

    if (diff.isRunSwitch) {
      hoveredNodeId = null;
      glowLayer.textContent = '';
      edgesLayer.textContent = '';
      traceLayer.textContent = '';
      arcsLayer.textContent = '';
      nodesLayer.textContent = '';
      portsLayer.textContent = '';
      glowEls.clear();
      edgeEls.clear();
      traceEls.clear();
      portEls.clear();
      arcEls.clear();
      nodeEls.clear();
      nodeRenderKeys.clear();
      rootNodeEl = null;
    }

    currentLayout = nextLayout;
    selectedSpanId = focusSpanId ?? null;

    setAttrs(svg, {
      viewBox: `0 0 ${nextLayout.width} ${nextLayout.height}`,
      width: nextLayout.width,
      height: nextLayout.height,
    });
    svg.style.width = `${nextLayout.width}px`;
    svg.style.height = `${nextLayout.height}px`;
    svg.style.minWidth = `${nextLayout.width}px`;
    svg.style.maxWidth = 'none';

    // 1. Reconcile arrowless gradient silk connectors + precision bezel port beads
    edgeGradsGroup.textContent = '';
    const nextEdgeKeys = new Set();
    for (const edge of nextLayout.edges) {
      nextEdgeKeys.add(edge.key);
      const gradId = safeGradId(edge.key);
      edgeGradsGroup.appendChild(buildUserSpaceEdgeGradient(gradId, edge));

      let pathEl = edgeEls.get(edge.key);
      const tr = diff.edgeTransitions.get(edge.key) ?? 'none';

      if (!pathEl) {
        pathEl = svgEl('path', {
          class: 'dag-edge',
          'data-edge-key': edge.key,
          fill: 'none',
          'stroke-linecap': 'round',
        });
        edgesLayer.appendChild(pathEl);
        edgeEls.set(edge.key, pathEl);
      }

      // Continuous winning path (WINNING_SPINE + promoted WINDOW_HOLD) forms one unbroken
      // smooth translucent gradient ribbon; off-spine branches use fine round dots (2 5.5).
      const isMainRibbon = edge.isOnWinningPath === true;
      const isFineDot = !isMainRibbon && !edge.isInFlight;
      const dashAttr = isMainRibbon ? null : edge.isInFlight ? '5 5' : '2 5.5';

      setAttrs(pathEl, {
        d: edge.pathD,
        stroke: `url(#${gradId})`,
        'stroke-width': isMainRibbon ? '1.65' : edge.isInFlight ? '1.8' : '1.55',
        'stroke-dasharray': dashAttr,
        opacity: isMainRibbon ? '0.94' : edge.isInFlight ? '0.92' : '0.86',
      });
      pathEl.classList.toggle('dag-edge-flow', edge.isInFlight);
      pathEl.classList.toggle('dag-edge-branch', isFineDot);

      // Soft ambient sheath along the entire continuous winning path (quiet, cohesive depth)
      let glowEl = glowEls.get(edge.key);
      if (isMainRibbon) {
        if (!glowEl) {
          glowEl = svgEl('path', {
            class: 'dag-spine-glow',
            'data-edge-key': edge.key,
            fill: 'none',
            'stroke-width': 6,
            'stroke-opacity': 0.1,
            'stroke-linecap': 'round',
          });
          glowLayer.appendChild(glowEl);
          glowEls.set(edge.key, glowEl);
        }
        setAttrs(glowEl, { d: edge.pathD, stroke: edge.color });
      } else if (glowEl) {
        glowEl.remove();
        glowEls.delete(edge.key);
      }

      // On-hover causal trace flow overlay (hidden at rest; smoothly glides along ALL edges
      // of the hovered node's causal lineage so flow always tells a complete story from root!)
      let traceEl = traceEls.get(edge.key);
      if (!traceEl) {
        traceEl = svgEl('path', {
          class: 'dag-trace-flow',
          'data-edge-key': edge.key,
          fill: 'none',
          'stroke-width': 2.1,
          'stroke-dasharray': '3 11',
          'stroke-linecap': 'round',
        });
        traceLayer.appendChild(traceEl);
        traceEls.set(edge.key, traceEl);
      }
      setAttrs(traceEl, {
        d: edge.pathD,
        stroke: edge.isWinning ? 'var(--ok-wave)' : edge.color,
      });

      // Precision docking port beads right on outer bezel edges (zero clunky arrowheads!)
      let pGroup = portEls.get(edge.key);
      if (!pGroup) {
        pGroup = svgEl('g', { class: 'dag-port-pair', 'data-edge-key': edge.key });
        pGroup.appendChild(
          svgEl('circle', { class: 'dag-port-start', r: 2.1, fill: 'var(--bg)', 'stroke-width': 1.3 })
        );
        pGroup.appendChild(svgEl('circle', { class: 'dag-port-end', r: 2.6, 'stroke-width': 1.3 }));
        portsLayer.appendChild(pGroup);
        portEls.set(edge.key, pGroup);
      }
      const pStart = pGroup.querySelector('.dag-port-start');
      const pEnd = pGroup.querySelector('.dag-port-end');
      if (pStart) {
        setAttrs(pStart, {
          cx: edge.startX,
          cy: edge.startY,
          stroke: edge.color,
          'stroke-opacity': 0.72,
        });
      }
      if (pEnd) {
        setAttrs(pEnd, {
          cx: edge.endX,
          cy: edge.endY,
          fill: isMainRibbon ? edge.color : 'var(--bg)',
          stroke: edge.color,
        });
      }

      if (diff.isRunSwitch && !edge.isInFlight) {
        triggerEdgeDraw(pathEl, edge.cascadeDelayMs ?? 0);
      } else if ((tr === 'enter' || tr === 'settle') && !edge.isInFlight) {
        triggerEdgeDraw(pathEl, 0);
      }
    }
    for (const [key, el] of edgeEls.entries()) {
      if (!nextEdgeKeys.has(key)) {
        el.remove();
        edgeEls.delete(key);
      }
    }
    for (const [key, el] of glowEls.entries()) {
      if (!nextEdgeKeys.has(key)) {
        el.remove();
        glowEls.delete(key);
      }
    }
    for (const [key, el] of traceEls.entries()) {
      if (!nextEdgeKeys.has(key)) {
        el.remove();
        traceEls.delete(key);
      }
    }
    for (const [key, el] of portEls.entries()) {
      if (!nextEdgeKeys.has(key)) {
        el.remove();
        portEls.delete(key);
      }
    }

    // 2. Reconcile causal propagation arcs (fine orchid dots + docking dot + frosted pill)
    const nextArcKeys = new Set();
    for (const arc of nextLayout.taintArcs) {
      nextArcKeys.add(arc.key);
      let g = arcEls.get(arc.key);
      const isNewArc = !g;
      if (!g) {
        g = svgEl('g', { class: 'dag-taint-arc', 'data-arc-key': arc.key });
        g.appendChild(
          svgEl('path', {
            class: 'dag-taint-arc-glow',
            fill: 'none',
            stroke: 'var(--propagated)',
            'stroke-width': 4.5,
            'stroke-opacity': 0.1,
            'stroke-linecap': 'round',
          })
        );
        g.appendChild(
          svgEl('path', {
            class: 'dag-taint-arc-path',
            fill: 'none',
            stroke: 'var(--propagated)',
            'stroke-width': 1.5,
            'stroke-dasharray': '2.5 5',
            'stroke-linecap': 'round',
          })
        );
        g.appendChild(
          svgEl('circle', {
            class: 'dag-taint-arc-end',
            r: 2.6,
            fill: 'var(--propagated)',
          })
        );
        g.appendChild(
          svgEl('rect', {
            class: 'dag-taint-arc-pill',
            rx: 9,
            ry: 9,
            height: 20,
            fill: 'var(--bg)',
            stroke: 'var(--propagated)',
            'stroke-width': 1,
            'stroke-opacity': 0.42,
          })
        );
        const lbl = svgEl('text', {
          class: 'dag-taint-arc-label',
          'text-anchor': 'middle',
          'font-size': 12,
          'font-weight': 500,
          fill: 'var(--propagated)',
        });
        g.appendChild(lbl);
        arcsLayer.appendChild(g);
        arcEls.set(arc.key, g);
      }
      const gEl = g.querySelector('.dag-taint-arc-glow');
      const pEl = g.querySelector('.dag-taint-arc-path');
      const eEl = g.querySelector('.dag-taint-arc-end');
      const rEl = g.querySelector('.dag-taint-arc-pill');
      const lEl = g.querySelector('.dag-taint-arc-label');
      if (gEl) setAttrs(gEl, { d: arc.pathD });
      if (pEl) setAttrs(pEl, { d: arc.pathD });
      if (eEl) setAttrs(eEl, { cx: arc.endX, cy: arc.endY });
      if (rEl) {
        setAttrs(rEl, {
          x: arc.labelX - arc.pillW / 2,
          y: arc.labelY - 14,
          width: arc.pillW,
        });
      }
      if (lEl) {
        setAttrs(lEl, { x: arc.labelX, y: arc.labelY });
        lEl.textContent = arc.label;
      }
      if (isNewArc && diff.isRunSwitch) {
        triggerNodeReveal(g, 240);
      }
    }
    for (const [key, el] of arcEls.entries()) {
      if (!nextArcKeys.has(key)) {
        el.remove();
        arcEls.delete(key);
      }
    }

    // 3. Reconcile root + span orbital nodes
    ensureRootNode(nextLayout.root, diff.isRunSwitch);

    const nextNodeIds = new Set();
    for (const node of nextLayout.nodes) {
      nextNodeIds.add(node.id);
      const isLatestWinner = node.id === latestWinnerId;
      let g = nodeEls.get(node.id);
      const tr = diff.nodeTransitions.get(node.id) ?? 'none';
      const renderKey = [
        node.x,
        node.y,
        node.taintRole,
        node.phase ?? '',
        node.onWinningSpine ? 1 : 0,
        node.highWasteFlag ? 1 : 0,
        isLatestWinner ? 1 : 0,
        node.topLabel,
        node.subLabel,
        node.badgeTag,
      ].join('|');

      if (!g) {
        g = svgEl('g', {
          class: 'dag-node-g',
          'data-node-id': node.id,
          'data-jump-span': node.spanId,
        });
        g.addEventListener('click', () => {
          const curNode = currentLayout?.nodes.find((n) => n.id === node.id);
          if (curNode && !curNode.isInFlight) {
            onSelectSpan(curNode.spanId);
          }
        });
        g.addEventListener('mouseenter', () => {
          hoveredNodeId = node.id;
          applyCausalState();
        });
        g.addEventListener('mouseleave', () => {
          if (hoveredNodeId === node.id) hoveredNodeId = null;
          applyCausalState();
        });
        nodesLayer.appendChild(g);
        nodeEls.set(node.id, g);
      }

      g.classList.toggle('is-inflight', node.isInFlight);
      if (nodeRenderKeys.get(node.id) !== renderKey || tr !== 'none') {
        renderNodeContent(g, node, tr, isLatestWinner);
        nodeRenderKeys.set(node.id, renderKey);
        if (diff.isRunSwitch) {
          triggerNodeReveal(g, node.cascadeDelayMs ?? 0);
        } else if (tr === 'enter') {
          triggerNodeReveal(g, 0);
        }
      }
    }

    for (const [id, el] of nodeEls.entries()) {
      if (!nextNodeIds.has(id)) {
        el.remove();
        nodeEls.delete(id);
        nodeRenderKeys.delete(id);
      }
    }

    applyCausalState();

    if (diff.isRunSwitch) {
      wrapEl.scrollLeft = 0;
    } else if (diff.hasNewNode && wasNearRightEdge && wrapEl.scrollWidth > wrapEl.clientWidth) {
      wrapEl.scrollTo({
        left: wrapEl.scrollWidth - wrapEl.clientWidth,
        behavior: 'smooth',
      });
    }
  }

  function setSelected(spanId) {
    selectedSpanId = spanId ?? null;
    applyCausalState();
  }

  function destroy() {
    // Cleanup hook retained for lifecycle symmetry.
  }

  return { update, setSelected, destroy };
}
