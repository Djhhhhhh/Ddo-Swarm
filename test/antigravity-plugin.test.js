import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  OBSERVER_CODES,
  applyRootCauseTainting,
  getSwarmOverview,
  getSwarmRunDetail,
  getSwarmRunEvents,
} from '../plugins/antigravity/server/data-reader.mjs';
import {
  RUNTIME_FILES,
  getInstallStatus,
  installAntigravityPlugin,
  uninstallAntigravityPlugin,
} from '../plugins/antigravity/scripts/install.mjs';
import { seedDemoRuns } from '../plugins/antigravity/scripts/seed-demo-run.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SOURCE_SERVER = path.join(REPO_ROOT, 'plugins', 'antigravity', 'server', 'mcp-server.mjs');

/**
 * Helper to speak MCP JSON-RPC 2.0 over stdio to a spawned mcp-server.mjs process.
 * @param {string} serverPath
 * @param {Record<string, string>} env
 */
function createMcpTestClient(serverPath, env) {
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderrBuf = '';
  child.stderr.on('data', (chunk) => {
    stderrBuf += String(chunk);
  });

  /** @type {Map<number, (msg: any) => void>} */
  const pending = new Map();
  let nextId = 1;
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const resolve = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  });

  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request ${method} timed out. stderr=${stderrBuf}`));
      }, 8000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  function notify(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  async function close() {
    rl.close();
    child.stdin.end();
    await new Promise((resolve) => {
      child.once('exit', resolve);
      setTimeout(() => {
        child.kill('SIGTERM');
        resolve();
      }, 1500);
    });
  }

  return { request, notify, close, getStderr: () => stderrBuf };
}

describe('Antigravity plugin data-reader, MCP App stdio server & standalone installer', () => {
  it('returns clean empty state when ledger.db does not exist yet', () => {
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ddo-swarm-empty-home-'));
    try {
      const res = getSwarmOverview({ swarmHome: emptyHome });
      assert.equal(res.code, OBSERVER_CODES.OK);
      assert.equal(res.overview.hasLedger, false);
      assert.deepEqual(res.overview.runs, []);
      assert.equal(res.overview.lattice.maxStep, 0);
      assert.equal(res.overview.metricsSummary.tamperFreeRate, 1);

      const bad = getSwarmRunDetail('../escape', { swarmHome: emptyHome });
      assert.equal(bad.code, OBSERVER_CODES.INVALID_REQUEST);
    } finally {
      fs.rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  it('hydrates creation context, 2D evaluation health lattice & resilient paginated events from real seeded runs', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ddo-swarm-plugin-home-'));
    try {
      const seeded = await seedDemoRuns({ swarmHome: tmpHome });
      assert.equal(seeded.runs.length, 2);
      const climbRunId = seeded.runs[0].runId;
      const tamperRunId = seeded.runs[1].runId;
      assert.ok(climbRunId);
      assert.ok(tamperRunId);

      const ov = getSwarmOverview({ swarmHome: tmpHome, limit: 20 });
      assert.equal(ov.code, OBSERVER_CODES.OK);
      assert.equal(ov.overview.hasLedger, true);
      assert.equal(ov.overview.runs.length, 2);
      assert.equal(ov.overview.lattice.maxStep, 4);
      assert.equal(ov.overview.metricsSummary.quarantineCount, 1);
      assert.ok(ov.overview.metricsSummary.tamperFreeRate < 1);
      assert.ok(ov.overview.metricsSummary.keepCount >= 3);

      const detail = getSwarmRunDetail(climbRunId, { swarmHome: tmpHome });
      assert.equal(detail.code, OBSERVER_CODES.OK);
      assert.equal(detail.detail.run.title, '查询吞吐率指标爬坡优化');
      assert.ok(detail.detail.run.goal && detail.detail.run.goal.includes('throughput_score'));
      assert.equal(detail.detail.creation.hasFlowStart, true);
      assert.deepEqual(detail.detail.creation.flowIds, ['perf-climb']);
      assert.equal(detail.detail.creation.strategy.mode, 'ratchet');
      assert.equal(detail.detail.spans.length, 4);
      assert.equal(detail.detail.run.bestMetric, 92);
      // Verify deterministic root-cause tainting and joined sub-agent I/O
      assert.equal(detail.detail.spans[0].taintRole, 'ROOT_CAUSE_FAIL');
      assert.equal(detail.detail.spans[1].taintRole, 'WINNING_SPINE');
      assert.equal(detail.detail.spans[3].taintRole, 'WINNING_SPINE');
      assert.ok(detail.detail.spans[1].priorFeedbackInjected.includes('SyntaxError'));
      assert.ok(detail.detail.spans[1].agentOutput.includes('score=58'));
      assert.equal(detail.detail.spans[1].driverKind, 'stub');

      // Append a partial trailing JSON line to verify live-write tolerance.
      fs.appendFileSync(detail.detail.run.logPath, '{"seq":9999,"event":"partial', 'utf8');
      const evPage1 = getSwarmRunEvents(climbRunId, {
        swarmHome: tmpHome,
        afterSeq: 0,
        limit: 5,
        eventType: 'all',
      });
      assert.equal(evPage1.code, OBSERVER_CODES.OK);
      assert.equal(evPage1.eventsPage.events.length, 5);
      assert.equal(evPage1.eventsPage.events[0].actorRole, 'orchestrator');
      assert.equal(evPage1.eventsPage.events[1].actorRole, 'sub_agent');
      assert.equal(evPage1.eventsPage.hasMore, true);

      const evPage2 = getSwarmRunEvents(climbRunId, {
        swarmHome: tmpHome,
        afterSeq: evPage1.eventsPage.lastSeq,
        limit: 50,
        eventType: 'span_eval',
      });
      assert.equal(evPage2.code, OBSERVER_CODES.OK);
      assert.ok(evPage2.eventsPage.events.every((e) => e.event === 'span_eval'));

      // Regression P1-2: tamper run has a window_hold Step #1 promoted by Step #2 + quarantined Step #3.
      const tamperDetail = getSwarmRunDetail(tamperRunId, { swarmHome: tmpHome });
      assert.equal(tamperDetail.code, OBSERVER_CODES.OK);
      assert.equal(tamperDetail.detail.spans.length, 3);
      assert.equal(tamperDetail.detail.spans[0].branchOutcome, 'window_hold');
      assert.equal(tamperDetail.detail.spans[0].taintRole, 'WINDOW_HOLD');
      assert.equal(tamperDetail.detail.spans[0].onWinningSpine, true);
      assert.ok(tamperDetail.detail.spans[0].taintReason.includes('胜出主干'));
      assert.equal(tamperDetail.detail.spans[1].taintRole, 'WINNING_SPINE');
      assert.equal(tamperDetail.detail.spans[2].taintRole, 'TAMPER_QUARANTINED');
      assert.equal(tamperDetail.detail.spans[2].evalDigestOk, false);
      assert.ok(tamperDetail.detail.spans[2].tamperedPaths.length > 0);

      // Regression P1-1: missing events.jsonl must NOT falsely flag healthy kept spans as tampered.
      fs.rmSync(detail.detail.run.logPath, { force: true });
      const noLogDetail = getSwarmRunDetail(climbRunId, { swarmHome: tmpHome });
      assert.equal(noLogDetail.code, OBSERVER_CODES.OK);
      assert.equal(noLogDetail.detail.spans[1].evalDigestOk, true);
      assert.equal(typeof noLogDetail.detail.spans[1].treeChanged, 'boolean');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('classifies PROPAGATED_FAIL for repeated errorFingerprint and guards unsafe install targets', () => {
    const tainted = applyRootCauseTainting([
      {
        spanId: 'r-sp-001',
        parentSpanId: null,
        branchOutcome: 'reset',
        verdictClass: 'ASSERT_FAILED',
        errorFingerprint: 'fp-same-err',
        metricDelta: null,
      },
      {
        spanId: 'r-sp-002',
        parentSpanId: null,
        branchOutcome: 'reset',
        verdictClass: 'ASSERT_FAILED',
        errorFingerprint: 'fp-same-err',
        metricDelta: null,
      },
      {
        spanId: 'r-sp-003',
        parentSpanId: null,
        branchOutcome: 'stopped',
        verdictClass: 'ASSERT_FAILED',
        errorFingerprint: 'fp-other',
        metricDelta: null,
      },
    ]);
    assert.equal(tainted[0].taintRole, 'ROOT_CAUSE_FAIL');
    assert.equal(tainted[0].taintSourceSpanId, 'r-sp-001');
    assert.equal(tainted[1].taintRole, 'PROPAGATED_FAIL');
    assert.equal(tainted[1].taintSourceSpanId, 'r-sp-001');
    assert.equal(tainted[2].taintRole, 'PROPAGATED_FAIL');
    assert.equal(tainted[2].taintSourceSpanId, 'r-sp-002');

    // Regression P2-2: refuse sourceRoot or repo ancestor as install/uninstall target.
    assert.throws(
      () => installAntigravityPlugin({ targetDir: path.join(REPO_ROOT, 'plugins', 'antigravity') }),
      /refusing unsafe target directory/
    );
    assert.throws(
      () => installAntigravityPlugin({ targetDir: REPO_ROOT }),
      /refusing unsafe target directory/
    );
    assert.throws(
      () => uninstallAntigravityPlugin({ targetDir: REPO_ROOT }),
      /refusing unsafe target directory/
    );
  });

  it('installs standalone copy with zero node_modules and serves full MCP App protocol from installed path', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ddo-swarm-mcp-home-'));
    const installParent = fs.mkdtempSync(path.join(os.tmpdir(), 'ddo-swarm-install-'));
    const targetDir = path.join(installParent, 'ddo-swarm');

    try {
      await seedDemoRuns({ swarmHome: tmpHome });

      // 1. Standalone copy install + idempotent overwrite upgrade check (leaves no .stage/.backup residue)
      const inst = installAntigravityPlugin({ targetDir });
      assert.equal(inst.installed, true);
      assert.equal(inst.pluginName, 'ddo-swarm');
      assert.equal(inst.files.length, RUNTIME_FILES.length);
      assert.equal(fs.existsSync(path.join(targetDir, 'node_modules')), false);

      const instUpgrade = installAntigravityPlugin({ targetDir });
      assert.equal(instUpgrade.installed, true);
      const leftoverTemp = fs
        .readdirSync(installParent)
        .filter((name) => name.includes('.stage-') || name.includes('.backup-'));
      assert.deepEqual(leftoverTemp, []);

      const status = getInstallStatus({ targetDir });
      assert.equal(status.installed, true);
      assert.equal(status.hasNodeModules, false);

      // 2. Boot MCP server strictly from the installed copy (independent of repo path)
      const installedServer = path.join(targetDir, 'server', 'mcp-server.mjs');
      const client = createMcpTestClient(installedServer, { DDO_SWARM_HOME: tmpHome });
      try {
        const init = await client.request('initialize', { protocolVersion: '2025-03-26' });
        assert.equal(init.result.serverInfo.name, 'ddo-swarm-observer');
        assert.ok(init.result.capabilities.tools);
        assert.ok(init.result.capabilities.resources);
        client.notify('notifications/initialized', {});

        const ping = await client.request('ping');
        assert.deepEqual(ping.result, {});

        const toolsRes = await client.request('tools/list');
        const toolNames = toolsRes.result.tools.map((t) => t.name);
        assert.deepEqual(toolNames, [
          'open_dashboard',
          'get_overview',
          'get_run_detail',
          'get_run_events',
        ]);
        const openTool = toolsRes.result.tools.find((t) => t.name === 'open_dashboard');
        assert.equal(openTool._meta.ui.resourceUri, 'ui://ddo-swarm/dashboard.html');
        const epTypes = openTool._meta['com.google.antigravity/ui'].entrypoints.map((e) => e.type);
        assert.deepEqual(epTypes, ['aux_pane', 'global']);

        const resList = await client.request('resources/list');
        assert.equal(resList.result.resources[0].uri, 'ui://ddo-swarm/dashboard.html');
        assert.equal(resList.result.resources[0].mimeType, 'text/html;profile=mcp-app');

        const resRead = await client.request('resources/read', { uri: 'ui://ddo-swarm/dashboard.html' });
        const html = resRead.result.contents[0].text;
        assert.equal(resRead.result.contents[0].mimeType, 'text/html;profile=mcp-app');
        assert.ok(html.includes('Ddo-Swarm'));
        assert.ok(Buffer.byteLength(html, 'utf8') < 10 * 1024 * 1024);
        assert.equal(/<script\s+src=["']https?:\/\//i.test(html), false);
        const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/);
        assert.ok(scriptMatch, 'dashboard.html must contain an inline <script> block');
        assert.doesNotThrow(() => new Function(scriptMatch[1]), 'inline dashboard JS must parse cleanly');

        const openCall = await client.request('tools/call', { name: 'open_dashboard', arguments: {} });
        assert.equal(openCall.result.isError, false);
        assert.equal(openCall.result.structuredContent.code, OBSERVER_CODES.OK);
        assert.equal(openCall.result.structuredContent.overview.runs.length, 2);
        assert.ok(openCall.result.structuredContent.selectedRun.creation.hasFlowStart);

        const badCall = await client.request('tools/call', {
          name: 'get_run_detail',
          arguments: { runId: '../bad' },
        });
        assert.equal(badCall.result.isError, true);
        assert.equal(badCall.result.structuredContent.code, OBSERVER_CODES.INVALID_REQUEST);

        const firstRunId = openCall.result.structuredContent.overview.runs[0].runId;
        const evCall = await client.request('tools/call', {
          name: 'get_run_events',
          arguments: { runId: firstRunId, afterSeq: 0, limit: 10, eventType: 'all' },
        });
        assert.equal(evCall.result.isError, false);
        assert.equal(evCall.result.structuredContent.code, OBSERVER_CODES.OK);
        assert.ok(evCall.result.structuredContent.eventsPage.events.length > 0);
        assert.ok(evCall.result.structuredContent.eventsPage.events[0].actorRole);

        const badRes = await client.request('resources/read', { uri: 'ui://ddo-swarm/missing.html' });
        assert.equal(badRes.error.code, -32002);

        const unknownTool = await client.request('tools/call', {
          name: 'nonexistent_tool',
          arguments: {},
        });
        assert.equal(unknownTool.result.isError, true);
      } finally {
        await client.close();
      }

      // 3. Clean uninstall
      const uninst = uninstallAntigravityPlugin({ targetDir });
      assert.equal(uninst.uninstalled, true);
      assert.equal(uninst.existed, true);
      assert.equal(fs.existsSync(targetDir), false);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(installParent, { recursive: true, force: true });
    }
  });

  it('also boots source mcp-server.mjs cleanly for direct repo verification', async () => {
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ddo-swarm-src-mcp-'));
    const client = createMcpTestClient(SOURCE_SERVER, { DDO_SWARM_HOME: emptyHome });
    try {
      const init = await client.request('initialize', { protocolVersion: '2025-03-26' });
      assert.equal(init.result.protocolVersion, '2025-03-26');
      const call = await client.request('tools/call', { name: 'open_dashboard', arguments: {} });
      assert.equal(call.result.isError, false);
      assert.equal(call.result.structuredContent.overview.hasLedger, false);
    } finally {
      await client.close();
      fs.rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  it('parses custom prompt templates via structured metadata and remains compatible with legacy English logs', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ddo-swarm-compat-home-'));
    try {
      const seeded = await seedDemoRuns({ swarmHome: tmpHome });
      const climbRunId = seeded.runs[0].runId;

      // Overwrite events.jsonl with a legacy English-only log (no flowTitle/flowGoal/priorFeedback metadata)
      const legacyLogPath = path.join(tmpHome, 'runs', climbRunId, 'events.jsonl');
      const originalLines = fs
        .readFileSync(legacyLogPath, 'utf8')
        .trim()
        .split(/\r?\n/)
        .map((l) => JSON.parse(l));

      let callIdx = 0;
      const legacyLines = originalLines.map((rec) => {
        if (rec.event !== 'call_start') return rec;
        callIdx += 1;
        const nextPayload = {
          ...rec.payload,
          metadata: { flowId: 'perf-climb', stepIndex: callIdx },
          input: {
            ...rec.payload.input,
            prompt:
              callIdx === 1
                ? '# AtomicFlow Dispatch: Legacy English Title (Step 1)\n\nLegacy English goal body\n\n## Guardrails & Rules\n- Keep clean'
                : '# AtomicFlow Dispatch: Legacy English Title (Step 2)\n\nLegacy English goal body\n\n## Previous Step Objective Feedback (ASSERT_FAILED)\nLegacy failure feedback line',
          },
        };
        return { ...rec, payload: nextPayload };
      });
      fs.writeFileSync(
        legacyLogPath,
        legacyLines.map((r) => JSON.stringify(r)).join('\n') + '\n',
        'utf8'
      );

      const legacyDetail = getSwarmRunDetail(climbRunId, { swarmHome: tmpHome });
      assert.equal(legacyDetail.code, OBSERVER_CODES.OK);
      assert.equal(legacyDetail.detail.run.title, 'Legacy English Title');
      assert.equal(legacyDetail.detail.run.goal, 'Legacy English goal body');
      assert.equal(legacyDetail.detail.spans[1].priorFeedbackInjected, 'Legacy failure feedback line');

      // Overwrite with wildly custom template + structured metadata -> metadata takes precedence cleanly
      const customLines = originalLines.map((rec) => {
        if (rec.event !== 'call_start') return rec;
        return {
          ...rec,
          payload: {
            ...rec.payload,
            metadata: {
              flowId: 'perf-climb',
              flowTitle: '自定义结构化标题',
              flowGoal: '自定义结构化目标',
              priorFeedback: '自定义上一步反馈',
              stepIndex: rec.payload?.metadata?.stepIndex ?? 1,
            },
            input: {
              ...rec.payload.input,
              prompt: '完全无标准标题格式的自定义 Prompt 正文',
            },
          },
        };
      });
      fs.writeFileSync(
        legacyLogPath,
        customLines.map((r) => JSON.stringify(r)).join('\n') + '\n',
        'utf8'
      );

      const customDetail = getSwarmRunDetail(climbRunId, { swarmHome: tmpHome });
      assert.equal(customDetail.code, OBSERVER_CODES.OK);
      assert.equal(customDetail.detail.run.title, '自定义结构化标题');
      assert.equal(customDetail.detail.run.goal, '自定义结构化目标');
      assert.equal(customDetail.detail.spans[1].priorFeedbackInjected, '自定义上一步反馈');

      // Append flow_resume & watchdog_recovery events and verify reader + bundled dashboard UI
      const maxSeq = customLines.reduce((m, r) => Math.max(m, r.seq ?? 0), 0);
      const extraRecords = [
        ...customLines,
        {
          seq: maxSeq + 1,
          ts: new Date().toISOString(),
          runId: climbRunId,
          callId: 'flow',
          event: 'watchdog_recovery',
          payload: { attempt: 1, maxAttempts: 1, stopReason: 'no_change_loop', fromProfile: 'stub', toProfile: 'stub' },
        },
        {
          seq: maxSeq + 2,
          ts: new Date().toISOString(),
          runId: climbRunId,
          callId: 'flow',
          event: 'flow_resume',
          payload: { resumedFromStep: 4, bestTreeSha: 'abc12345', resetToBest: false },
        },
      ];
      fs.writeFileSync(
        legacyLogPath,
        extraRecords.map((r) => JSON.stringify(r)).join('\n') + '\n',
        'utf8'
      );

      const resumedDetail = getSwarmRunDetail(climbRunId, { swarmHome: tmpHome });
      assert.equal(resumedDetail.code, OBSERVER_CODES.OK);
      assert.equal(resumedDetail.detail.creation.recoveryCount, 1);
      assert.equal(resumedDetail.detail.creation.resumeCount, 1);

      const recEvents = getSwarmRunEvents(climbRunId, {
        swarmHome: tmpHome,
        eventType: 'watchdog_recovery',
      });
      assert.equal(recEvents.code, OBSERVER_CODES.OK);
      assert.equal(recEvents.eventsPage.events.length, 1);
      assert.equal(recEvents.eventsPage.events[0].actorRole, 'orchestrator');

      const builtHtml = fs.readFileSync(
        path.join(REPO_ROOT, 'plugins', 'antigravity', 'dist', 'dashboard.html'),
        'utf8'
      );
      const srcUi = fs.readFileSync(
        path.join(REPO_ROOT, 'plugins', 'antigravity', 'ui', 'src', 'app.js'),
        'utf8'
      );
      assert.ok(builtHtml.includes('btn-resume-run'));
      assert.ok(builtHtml.includes('ddo-swarm flow --resume'));
      assert.ok(srcUi.includes('原 Run 续跑'));
      assert.ok(srcUi.includes('不要询问底层策略参数'));
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
