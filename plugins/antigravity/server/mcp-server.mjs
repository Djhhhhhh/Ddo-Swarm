#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  OBSERVER_CODES,
  SAFE_ID_RE,
  VALID_EVENT_TYPES,
  VALID_RUN_STATUS_FILTERS,
  getSwarmOverview,
  getSwarmRunDetail,
  getSwarmRunEvents,
} from './data-reader.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const APP_URI = 'ui://ddo-swarm/dashboard.html';
const APP_MIME = 'text/html;profile=mcp-app';
const SERVER_INFO = {
  name: 'ddo-swarm-observer',
  version: '0.1.0',
};

const TOOLS = [
  {
    name: 'open_dashboard',
    title: 'Ddo-Swarm',
    description:
      'Open the Ddo-Swarm visual review dashboard (creation context, dynamic 2D evaluation health lattice, evolution DAG, metric curve, and event stream).',
    inputSchema: {
      type: 'object',
      properties: {
        runId: {
          type: 'string',
          description: 'Optional runId to focus initially; defaults to the latest run.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 30,
          description: 'Maximum number of recent runs in the evaluation lattice (default 20).',
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Ddo-Swarm' },
          { type: 'global', title: 'Ddo-Swarm' },
        ],
      },
    },
  },
  {
    name: 'get_overview',
    title: 'Get Ddo-Swarm Overview & Lattice',
    description:
      'Read Ddo-Swarm runs list, sanitized config summary, global evaluation KPIs, and 2D evaluation health lattice.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 30,
          description: 'Max runs to include (1-30, default 20).',
        },
        status: {
          type: 'string',
          enum: ['all', 'running', 'completed', 'stopped', 'tampered', 'failed'],
          description: 'Filter runs by status (default all).',
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ['app', 'model'],
      },
    },
  },
  {
    name: 'get_run_detail',
    title: 'Get Ddo-Swarm Run Detail',
    description:
      'Read one run including creation context (flow_start / call_start), ordered operator_spans, and initial events.jsonl page.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: {
          type: 'string',
          description: 'Target Ddo-Swarm runId.',
        },
        eventLimit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'Initial event page size (default 80).',
        },
      },
      required: ['runId'],
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ['app', 'model'],
      },
    },
  },
  {
    name: 'get_run_events',
    title: 'Poll Run Events',
    description:
      'App-only paginated/incremental reader for a run events.jsonl stream with payload size caps.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: {
          type: 'string',
          description: 'Target Ddo-Swarm runId.',
        },
        afterSeq: {
          type: 'integer',
          minimum: 0,
          description: 'Return events strictly after this seq number (default 0).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'Max events per page (default 80).',
        },
        eventType: {
          type: 'string',
          enum: [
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
          ],
          description: 'Event type filter (default all).',
        },
      },
      required: ['runId'],
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
];

/**
 * Resolve bundled dashboard HTML path (supports DDO_SWARM_APP_HTML override for fast dev iteration).
 */
function resolveDashboardHtmlPath() {
  const override = process.env.DDO_SWARM_APP_HTML;
  if (typeof override === 'string' && override.trim().length > 0) {
    return path.resolve(override.trim());
  }
  return path.join(PLUGIN_ROOT, 'dist', 'dashboard.html');
}

/**
 * Parse bounded integer argument.
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @param {string} fieldName
 */
function parseBoundedInt(value, fallback, min, max, fieldName) {
  if (value === undefined || value === null) return { ok: true, value: fallback };
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    return { ok: false, error: `${fieldName} must be an integer between ${min} and ${max}` };
  }
  return { ok: true, value };
}

/**
 * Build concise plain-text fallback summary for model & non-UI clients.
 * @param {Record<string, any>} overview
 * @param {Record<string, any> | null} selectedRun
 */
function formatOverviewText(overview, selectedRun) {
  if (!overview.hasLedger || overview.runs.length === 0) {
    return [
      `Ddo-Swarm 观测台（${overview.swarmHome}）`,
      'ledger.db 中暂无运行记录。',
      '请运行 `ddo-swarm flow --spec <flow.json>` 或执行演示数据脚本生成运行轨迹。',
    ].join('\n');
  }
  const m = overview.metricsSummary;
  const lines = [
    `Ddo-Swarm 观测台（${overview.swarmHome}）`,
    `总运行：${m.totalRuns} ｜ 总步数：${m.totalSpans} ｜ 保留率：${(m.keepRate * 100).toFixed(1)}% ｜ 零篡改率：${(m.tamperFreeRate * 100).toFixed(1)}% ｜ 平均浪费率：${(m.avgWasteRatio * 100).toFixed(1)}%`,
  ];
  if (selectedRun?.run) {
    const r = selectedRun.run;
    lines.push(
      `当前聚焦：${r.title || r.runId}（${r.runId}）[${r.status}/${r.stopReason ?? '—'}] 策略=${r.strategyMode} 步数=${r.totalSteps} 保留=${r.keptCount} 最优指标=${r.bestMetric ?? '—'}`
    );
  }
  return lines.join('\n');
}

/**
 * Execute an MCP tools/call request.
 * @param {string} name
 * @param {Record<string, any>} args
 */
function handleToolCall(name, args) {
  const safeArgs = args && typeof args === 'object' ? args : {};

  if (name === 'open_dashboard') {
    const limCheck = parseBoundedInt(safeArgs.limit, 20, 1, 30, 'limit');
    if (!limCheck.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: limCheck.error }],
        structuredContent: { code: OBSERVER_CODES.INVALID_REQUEST, message: limCheck.error },
      };
    }
    if (safeArgs.runId !== undefined && safeArgs.runId !== null) {
      if (typeof safeArgs.runId !== 'string' || !SAFE_ID_RE.test(safeArgs.runId)) {
        const msg = `invalid runId: ${String(safeArgs.runId)}`;
        return {
          isError: true,
          content: [{ type: 'text', text: msg }],
          structuredContent: { code: OBSERVER_CODES.INVALID_REQUEST, message: msg },
        };
      }
    }

    const ovRes = getSwarmOverview({ limit: limCheck.value, status: 'all' });
    if (ovRes.code !== OBSERVER_CODES.OK || !ovRes.overview) {
      return {
        isError: true,
        content: [{ type: 'text', text: ovRes.message ?? 'failed to load overview' }],
        structuredContent: { code: ovRes.code, message: ovRes.message ?? 'failed to load overview' },
      };
    }

    const targetRunId = safeArgs.runId ?? ovRes.overview.runs[0]?.runId ?? null;
    let selectedRun = null;
    if (targetRunId) {
      const detailRes = getSwarmRunDetail(targetRunId, { eventLimit: 80 });
      if (detailRes.code === OBSERVER_CODES.OK) {
        selectedRun = detailRes.detail;
      } else if (safeArgs.runId) {
        return {
          isError: true,
          content: [{ type: 'text', text: detailRes.message ?? `run not found: ${targetRunId}` }],
          structuredContent: { code: detailRes.code, message: detailRes.message },
        };
      }
    }

    return {
      isError: false,
      content: [{ type: 'text', text: formatOverviewText(ovRes.overview, selectedRun) }],
      structuredContent: {
        code: OBSERVER_CODES.OK,
        overview: ovRes.overview,
        selectedRun,
      },
    };
  }

  if (name === 'get_overview') {
    const limCheck = parseBoundedInt(safeArgs.limit, 20, 1, 30, 'limit');
    if (!limCheck.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: limCheck.error }],
        structuredContent: { code: OBSERVER_CODES.INVALID_REQUEST, message: limCheck.error },
      };
    }
    const status = safeArgs.status ?? 'all';
    if (typeof status !== 'string' || !VALID_RUN_STATUS_FILTERS.has(status)) {
      const msg = `invalid status filter: ${String(status)}`;
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
        structuredContent: { code: OBSERVER_CODES.INVALID_REQUEST, message: msg },
      };
    }
    const ovRes = getSwarmOverview({ limit: limCheck.value, status });
    if (ovRes.code !== OBSERVER_CODES.OK || !ovRes.overview) {
      return {
        isError: true,
        content: [{ type: 'text', text: ovRes.message ?? 'failed to read overview' }],
        structuredContent: { code: ovRes.code, message: ovRes.message },
      };
    }
    return {
      isError: false,
      content: [{ type: 'text', text: formatOverviewText(ovRes.overview, null) }],
      structuredContent: {
        code: OBSERVER_CODES.OK,
        overview: ovRes.overview,
      },
    };
  }

  if (name === 'get_run_detail') {
    const limCheck = parseBoundedInt(safeArgs.eventLimit, 80, 1, 200, 'eventLimit');
    if (!limCheck.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: limCheck.error }],
        structuredContent: { code: OBSERVER_CODES.INVALID_REQUEST, message: limCheck.error },
      };
    }
    const res = getSwarmRunDetail(safeArgs.runId, { eventLimit: limCheck.value });
    if (res.code !== OBSERVER_CODES.OK || !res.detail) {
      return {
        isError: true,
        content: [{ type: 'text', text: res.message ?? 'failed to load run detail' }],
        structuredContent: { code: res.code, message: res.message, detail: null },
      };
    }
    const r = res.detail.run;
    return {
      isError: false,
      content: [
        {
          type: 'text',
          text: `运行 ${r.title || r.runId}（${r.runId}，${r.status}/${r.stopReason ?? '—'}）：策略=${r.strategyMode}，步数=${r.totalSteps}，保留=${r.keptCount}，回退=${r.resetCount}，最优指标=${r.bestMetric ?? '—'}，目录=${r.cwd}`,
        },
      ],
      structuredContent: {
        code: OBSERVER_CODES.OK,
        detail: res.detail,
      },
    };
  }

  if (name === 'get_run_events') {
    const afterCheck = parseBoundedInt(safeArgs.afterSeq, 0, 0, 1_000_000_000, 'afterSeq');
    if (!afterCheck.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: afterCheck.error }],
        structuredContent: { code: OBSERVER_CODES.INVALID_REQUEST, message: afterCheck.error },
      };
    }
    const limCheck = parseBoundedInt(safeArgs.limit, 80, 1, 200, 'limit');
    if (!limCheck.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: limCheck.error }],
        structuredContent: { code: OBSERVER_CODES.INVALID_REQUEST, message: limCheck.error },
      };
    }
    const eventType = safeArgs.eventType ?? 'all';
    if (typeof eventType !== 'string' || !VALID_EVENT_TYPES.has(eventType)) {
      const msg = `invalid eventType: ${String(eventType)}`;
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
        structuredContent: { code: OBSERVER_CODES.INVALID_REQUEST, message: msg },
      };
    }

    const res = getSwarmRunEvents(safeArgs.runId, {
      afterSeq: afterCheck.value,
      limit: limCheck.value,
      eventType,
    });
    if (res.code !== OBSERVER_CODES.OK || !res.eventsPage) {
      return {
        isError: true,
        content: [{ type: 'text', text: res.message ?? 'failed to read events' }],
        structuredContent: { code: res.code, message: res.message, eventsPage: null },
      };
    }
    return {
      isError: false,
      content: [
        {
          type: 'text',
          text: `已加载 ${res.eventsPage.runId} 的 ${res.eventsPage.events.length} 条事件（lastSeq=${res.eventsPage.lastSeq}）`,
        },
      ],
      structuredContent: {
        code: OBSERVER_CODES.OK,
        eventsPage: res.eventsPage,
      },
    };
  }

  return {
    isError: true,
    content: [{ type: 'text', text: `unknown tool: ${name}` }],
    structuredContent: { code: OBSERVER_CODES.NOT_FOUND, message: `unknown tool: ${name}` },
  };
}

/**
 * Send a JSON-RPC 2.0 response line over stdout.
 * @param {Record<string, unknown>} msg
 */
function writeResponse(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

/**
 * Process one incoming JSON-RPC 2.0 message.
 * @param {Record<string, any>} req
 */
function handleMessage(req) {
  const hasId = req && Object.prototype.hasOwnProperty.call(req, 'id') && req.id !== undefined;
  const id = hasId ? req.id : null;
  const method = req?.method;

  // Notifications require no response.
  if (!hasId) {
    return;
  }

  try {
    if (method === 'initialize') {
      const protocolVersion =
        typeof req.params?.protocolVersion === 'string' && req.params.protocolVersion
          ? req.params.protocolVersion
          : '2025-03-26';
      writeResponse({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: SERVER_INFO,
        },
      });
      return;
    }

    if (method === 'ping') {
      writeResponse({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      writeResponse({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'tools/call') {
      const toolName = req.params?.name;
      const toolArgs = req.params?.arguments ?? {};
      if (typeof toolName !== 'string') {
        writeResponse({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'tools/call requires string params.name' },
        });
        return;
      }
      const result = handleToolCall(toolName, toolArgs);
      writeResponse({ jsonrpc: '2.0', id, result });
      return;
    }

    if (method === 'resources/list') {
      writeResponse({
        jsonrpc: '2.0',
        id,
        result: {
          resources: [
            {
              uri: APP_URI,
              name: 'Ddo-Swarm Observer Dashboard',
              description:
                'Interactive single-file MCP App dashboard for Ddo-Swarm run creation context, 2D evaluation health lattice, evolution DAG, and event streams.',
              mimeType: APP_MIME,
              _meta: {
                ui: {
                  prefersBorder: false,
                },
              },
            },
          ],
        },
      });
      return;
    }

    if (method === 'resources/read') {
      const uri = req.params?.uri;
      if (uri !== APP_URI) {
        writeResponse({
          jsonrpc: '2.0',
          id,
          error: { code: -32002, message: `resource not found: ${String(uri)}` },
        });
        return;
      }
      const htmlPath = resolveDashboardHtmlPath();
      if (!fs.existsSync(htmlPath)) {
        writeResponse({
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: `dashboard HTML asset missing: ${htmlPath}` },
        });
        return;
      }
      const html = fs.readFileSync(htmlPath, 'utf8');
      writeResponse({
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri: APP_URI,
              mimeType: APP_MIME,
              text: html,
              _meta: {
                ui: {
                  prefersBorder: false,
                },
              },
            },
          ],
        },
      });
      return;
    }

    writeResponse({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `method not found: ${String(method)}` },
    });
  } catch (err) {
    process.stderr.write(
      `[ddo-swarm-observer] error handling ${String(method)}: ${err instanceof Error ? err.stack : String(err)}\n`
    );
    writeResponse({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32603,
        message: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    process.stderr.write(
      `[ddo-swarm-observer] failed to parse JSON-RPC line: ${err instanceof Error ? err.message : String(err)}\n`
    );
    writeResponse({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'parse error' },
    });
    return;
  }
  handleMessage(parsed);
});

rl.on('close', () => {
  process.exit(0);
});
