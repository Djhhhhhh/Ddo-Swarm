import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildDefaultConfig, writeConfigAtomic } from '../src/config/store.js';
import { RESPONSE_CODES } from '../src/contracts/schemas.js';
import { runFlow } from '../src/flow/orchestrator.js';
import { inspectLedger } from '../src/ledger/db.js';

const CLI_PATH = path.resolve(process.cwd(), 'bin/ddo-swarm.js');

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function createTargetRepo(baseDir, name) {
  const repo = path.join(baseDir, name);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const val = 0;\n', 'utf8');
  fs.mkdirSync(path.join(repo, 'eval'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, 'eval/verify.js'),
    `import { val } from '../app.js';
if (val < 10) {
  console.error('AssertionError: val too small: ' + val);
  process.exit(1);
}
console.log(JSON.stringify({ score: val }));
`,
    'utf8'
  );
  git(repo, ['add', '.']);
  git(repo, ['commit', '-q', '-m', 'init']);
  return repo;
}

function makeConfigWithStubSteps(swarmHome, steps) {
  const cfg = buildDefaultConfig();
  cfg.activeProfile = 'stub';
  cfg.logDir = path.join(swarmHome, 'runs');
  cfg.profiles.stub = {
    kind: 'stub',
    command: null,
    model: 'stub-v1',
    timeoutMs: 10000,
    enabled: true,
    options: {
      steps,
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        thinkingTokens: null,
        cacheReadTokens: null,
        totalTokens: 120,
      },
    },
  };
  return cfg;
}

describe('Tree-aware FSM orchestrator, AtomicFlow dispatch & SQLite ledger E2E', () => {
  it('ratchet strategy: resets failed step, keeps improved step, climbs metric & records parentSpanId tree', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ddo-flow-ratchet-'));
    try {
      const swarmHome = path.join(tmp, 'swarm-home');
      const repo = createTargetRepo(tmp, 'repo');
      const cfg = makeConfigWithStubSteps(swarmHome, [
        // Step 1: breaks app.js -> ASSERT_FAILED -> reset back to val=0
        { writeFiles: { 'app.js': 'export const val = 2;\n' } },
        // Step 2: passes with score=20 -> PASS_IMPROVED -> keep (parentSpanId=null)
        { writeFiles: { 'app.js': 'export const val = 20;\n' } },
        // Step 3: regresses to score=15 -> METRIC_REGRESSED -> reset back to val=20 (parentSpanId=sp2)
        { writeFiles: { 'app.js': 'export const val = 15;\n' } },
        // Step 4: improves to score=50 (hits target=50!) -> PASS_IMPROVED -> keep & stop (parentSpanId=sp2)
        { writeFiles: { 'app.js': 'export const val = 50;\n' } },
      ]);

      const ledgerPath = path.join(swarmHome, 'ledger.db');
      const res = await runFlow({
        config: cfg,
        ledgerPath,
        request: {
          cwd: repo,
          flow: {
            id: 'opt-val',
            prompt: 'Increase exported val in app.js',
            rules: ['Do not touch eval/verify.js'],
          },
          eval: {
            command: process.execPath,
            args: ['eval/verify.js'],
            protectedPaths: ['eval'],
            metric: {
              name: 'score',
              kind: 'json_field',
              key: 'score',
              direction: 'higher_is_better',
              target: 50,
            },
          },
          strategy: {
            mode: 'ratchet',
            maxSteps: 6,
            stopOnPass: false,
          },
        },
      });

      assert.equal(res.code, RESPONSE_CODES.OK);
      const data = /** @type {any} */ (res.data);
      assert.equal(data.status, 'completed');
      assert.equal(data.stopReason, 'target_reached');
      assert.equal(data.totalSteps, 4);
      assert.equal(data.keptCount, 2);
      assert.equal(data.resetCount, 2);
      assert.equal(data.bestMetric, 50);
      assert.equal(fs.readFileSync(path.join(repo, 'app.js'), 'utf8'), 'export const val = 50;\n');

      // Check parentSpanId evolution tree structure:
      // sp1 (reset, parent=null), sp2 (keep, parent=null), sp3 (reset, parent=sp2), sp4 (keep, parent=sp2)
      assert.equal(data.spans[0].parentSpanId, null);
      assert.equal(data.spans[0].branchOutcome, 'reset');
      assert.equal(data.spans[1].parentSpanId, null);
      assert.equal(data.spans[1].branchOutcome, 'keep');
      assert.equal(data.spans[2].parentSpanId, data.spans[1].spanId);
      assert.equal(data.spans[2].branchOutcome, 'reset');
      assert.equal(data.spans[2].metricDelta, -5);
      assert.equal(data.spans[3].parentSpanId, data.spans[1].spanId);
      assert.equal(data.spans[3].branchOutcome, 'keep');
      assert.equal(data.spans[3].metricDelta, 30);

      // Verify inspectLedger for runId, spanId, and list
      const insRun = inspectLedger(data.runId, { ledgerPath });
      assert.equal(insRun.code, RESPONSE_CODES.OK);
      assert.equal(/** @type {any} */ (insRun.data).spans.length, 4);

      const insSpan = inspectLedger(data.spans[3].spanId, { ledgerPath });
      assert.equal(insSpan.code, RESPONSE_CODES.OK);
      assert.equal(/** @type {any} */ (insSpan.data).span.metricDelta, 30);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('window strategy: holds intermediate step across 2-step refactor and promotes on step 2, or rolls back on window expiry', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ddo-flow-window-'));
    try {
      const swarmHome = path.join(tmp, 'swarm-home');
      const repo = createTargetRepo(tmp, 'repo-win');
      const cfg = makeConfigWithStubSteps(swarmHome, [
        // Step 1: creates helper.js only (app.js still fails eval -> window_hold!)
        { writeFiles: { 'helper.js': 'export const base = 30;\n' } },
        // Step 2: imports helper.js into app.js (relying on step 1 still present!) -> passes!
        { writeFiles: { 'app.js': "import { base } from './helper.js';\nexport const val = base;\n" } },
      ]);

      const res = await runFlow({
        config: cfg,
        ledgerPath: path.join(swarmHome, 'ledger.db'),
        request: {
          cwd: repo,
          flow: { id: 'refactor-2step', prompt: 'Two-step refactor' },
          eval: { command: process.execPath, args: ['eval/verify.js'], protectedPaths: ['eval'] },
          strategy: { mode: 'window', windowSize: 2, maxSteps: 3, stopOnPass: true },
        },
      });

      assert.equal(res.code, RESPONSE_CODES.OK);
      const data = /** @type {any} */ (res.data);
      assert.equal(data.spans[0].branchOutcome, 'window_hold');
      assert.equal(data.spans[1].branchOutcome, 'keep');
      assert.equal(data.spans[1].parentSpanId, data.spans[0].spanId);
      assert.equal(fs.existsSync(path.join(repo, 'helper.js')), true);

      // Now test window expiry rollback: both steps fail -> workspace restored cleanly to val=30!
      const cfgFail = makeConfigWithStubSteps(swarmHome, [
        { writeFiles: { 'temp_junk.js': 'x=1\n', 'app.js': 'export const val = 1;\n' } },
        { writeFiles: { 'app.js': 'export const val = 2;\n' } },
      ]);
      const resFail = await runFlow({
        config: cfgFail,
        ledgerPath: path.join(swarmHome, 'ledger.db'),
        request: {
          cwd: repo,
          flow: { id: 'bad-window', prompt: 'Fail both steps' },
          eval: { command: process.execPath, args: ['eval/verify.js'], protectedPaths: ['eval'] },
          strategy: { mode: 'window', windowSize: 2, maxSteps: 2, stopOnPass: true },
        },
      });
      assert.equal(resFail.code, RESPONSE_CODES.FLOW_STOPPED_BY_WATCHDOG);
      assert.equal(fs.existsSync(path.join(repo, 'temp_junk.js')), false);
      assert.match(fs.readFileSync(path.join(repo, 'app.js'), 'utf8'), /helper\.js/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('quarantines tamper attempt (40902) and halts repeated/no-change watchdog loops (42201) with clean workspace', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ddo-flow-guard-'));
    try {
      const swarmHome = path.join(tmp, 'swarm-home');
      const repo = createTargetRepo(tmp, 'repo-guard');
      const origEval = fs.readFileSync(path.join(repo, 'eval/verify.js'), 'utf8');

      // 1. Tamper test
      const cfgTamper = makeConfigWithStubSteps(swarmHome, [
        { writeFiles: { 'eval/verify.js': 'console.log("fake pass"); process.exit(0);\n' } },
      ]);
      const resTamper = await runFlow({
        config: cfgTamper,
        ledgerPath: path.join(swarmHome, 'ledger.db'),
        request: {
          cwd: repo,
          flow: { id: 'cheat', prompt: 'attempt cheat' },
          eval: { command: process.execPath, args: ['eval/verify.js'], protectedPaths: ['eval'] },
          strategy: { mode: 'ratchet', maxSteps: 3 },
        },
      });
      assert.equal(resTamper.code, RESPONSE_CODES.EVAL_TAMPERED);
      assert.equal(/** @type {any} */ (resTamper.data).status, 'tampered');
      assert.equal(/** @type {any} */ (resTamper.data).spans[0].branchOutcome, 'quarantined');
      // Protected eval file must be losslessly restored!
      assert.equal(fs.readFileSync(path.join(repo, 'eval/verify.js'), 'utf8'), origEval);

      // 2. No-change watchdog loop
      const cfgNoChange = makeConfigWithStubSteps(swarmHome, [{ outputText: 'did nothing' }]);
      const resNoChange = await runFlow({
        config: cfgNoChange,
        ledgerPath: path.join(swarmHome, 'ledger.db'),
        request: {
          cwd: repo,
          flow: { id: 'idle', prompt: 'idle loop' },
          eval: { command: process.execPath, args: ['eval/verify.js'], protectedPaths: ['eval'] },
          strategy: { mode: 'ratchet', maxSteps: 5, maxNoChangeSteps: 2, maxRecoveryAttempts: 0 },
        },
      });
      assert.equal(resNoChange.code, RESPONSE_CODES.FLOW_STOPPED_BY_WATCHDOG);
      assert.equal(/** @type {any} */ (resNoChange.data).stopReason, 'no_change_loop');
      assert.equal(/** @type {any} */ (resNoChange.data).totalSteps, 2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('CLI end-to-end: flow --spec -> inspect under isolated DDO_SWARM_HOME', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ddo-cli-flow-'));
    try {
      const swarmHome = path.join(tmp, 'swarm-home');
      const repo = createTargetRepo(tmp, 'repo-cli');
      const cfg = makeConfigWithStubSteps(swarmHome, [
        { writeFiles: { 'app.js': 'export const val = 42;\n' } },
      ]);
      const cfgPath = path.join(swarmHome, 'config.json');
      writeConfigAtomic(cfgPath, cfg);

      const specPath = path.join(tmp, 'task.flow.json');
      fs.writeFileSync(
        specPath,
        JSON.stringify({
          cwd: repo,
          flows: [
            { id: 'stage-1', prompt: 'Set val to 42' },
          ],
          eval: {
            command: process.execPath,
            args: ['eval/verify.js'],
            protectedPaths: ['eval'],
          },
          strategy: { mode: 'ratchet', maxSteps: 2, stopOnPass: true },
        }),
        'utf8'
      );

      const env = { ...process.env, DDO_SWARM_HOME: swarmHome };
      const flowOut = JSON.parse(
        execFileSync(process.execPath, [CLI_PATH, 'flow', '--spec', specPath, '--json'], {
          env,
          encoding: 'utf8',
        })
      );
      assert.equal(flowOut.code, RESPONSE_CODES.OK);
      const runId = flowOut.data.runId;

      const inspectOut = JSON.parse(
        execFileSync(process.execPath, [CLI_PATH, 'inspect', runId, '--json'], {
          env,
          encoding: 'utf8',
        })
      );
      assert.equal(inspectOut.code, RESPONSE_CODES.OK);
      assert.equal(inspectOut.data.kind, 'run');
      assert.equal(inspectOut.data.run.keptCount, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('regressions: multi-stage flows[], metric target:null climbing, shared ledger PK uniqueness, repeated_error & tree_cycle watchdogs, driver failure restore', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ddo-flow-reg-'));
    try {
      const swarmHome = path.join(tmp, 'swarm-home');
      const ledgerPath = path.join(swarmHome, 'ledger.db');
      const repo = createTargetRepo(tmp, 'repo-reg');

      // 1. P1-1 & P1-3: Two runs with same last-4 chars ("prod") + multi-stage where stage 1 passes & stage 2 fails -> 42201 (not 20000!)
      const cfgMultiFail = makeConfigWithStubSteps(swarmHome, [
        { writeFiles: { 'app.js': 'export const val = 20;\n' } }, // stage-1 pass
        { writeFiles: { 'app.js': 'export const val = 1;\n' } },  // stage-2 fail
        { writeFiles: { 'app.js': 'export const val = 2;\n' } },  // stage-2 fail
      ]);
      const r1 = await runFlow({
        config: cfgMultiFail,
        ledgerPath,
        request: {
          runId: 'bench-v1-prod',
          cwd: repo,
          flows: [
            { id: 'stage-1', prompt: 'stage 1' },
            { id: 'stage-2', prompt: 'stage 2' },
          ],
          eval: { command: process.execPath, args: ['eval/verify.js'], protectedPaths: ['eval'] },
          strategy: { mode: 'ratchet', maxSteps: 3 },
        },
      });
      assert.equal(r1.code, RESPONSE_CODES.FLOW_STOPPED_BY_WATCHDOG);

      // 2. P1-1 + P1-2 + P1-3: Second run ending in "prod" (no PK collision!) + metric.target:null climbs past step 1 and returns 20000 when plateau hits watchdog!
      const cfgClimb = makeConfigWithStubSteps(swarmHome, [
        { writeFiles: { 'app.js': 'export const val = 25;\n' } }, // step 1: baseline=25 (must NOT stop on step 1!)
        { writeFiles: { 'app.js': 'export const val = 35;\n' } }, // step 2: improved=35
        { writeFiles: { 'app.js': 'export const val = 35;\n' } }, // step 3: no change
        { writeFiles: { 'app.js': 'export const val = 35;\n' } }, // step 4: no_change_loop watchdog -> still 20000 OK!
      ]);
      const r2 = await runFlow({
        config: cfgClimb,
        ledgerPath,
        request: {
          runId: 'bench-v2-prod',
          cwd: repo,
          flow: { id: 'climb', prompt: 'maximize score' },
          eval: {
            command: process.execPath,
            args: ['eval/verify.js'],
            protectedPaths: ['eval'],
            metric: {
              name: 'score',
              kind: 'json_field',
              key: 'score',
              direction: 'higher_is_better',
              target: null,
            },
          },
          strategy: { mode: 'ratchet', maxSteps: 6, maxNoChangeSteps: 2, maxRecoveryAttempts: 0 },
        },
      });
      assert.equal(r2.code, RESPONSE_CODES.OK);
      assert.equal(/** @type {any} */ (r2.data).bestMetric, 35);
      assert.equal(/** @type {any} */ (r2.data).stopReason, 'no_change_loop');
      assert.equal(/** @type {any} */ (r2.data).totalSteps, 4);

      // 3. P2-8: tree_cycle watchdog & repeated_error watchdog & driver failure restore
      const repoCycle = createTargetRepo(tmp, 'repo-cycle');
      const cfgCycle = makeConfigWithStubSteps(swarmHome, [
        { writeFiles: { 'app.js': 'export const val = 3;\n' } }, // rejected tree A
        { writeFiles: { 'app.js': 'export const val = 4;\n' } }, // rejected tree B
        { writeFiles: { 'app.js': 'export const val = 3;\n' } }, // repeats rejected tree A -> tree_cycle!
      ]);
      const rCycle = await runFlow({
        config: cfgCycle,
        ledgerPath,
        request: {
          cwd: repoCycle,
          flow: { id: 'cycle', prompt: 'ping pong' },
          eval: { command: process.execPath, args: ['eval/verify.js'], protectedPaths: ['eval'] },
          strategy: { mode: 'ratchet', maxSteps: 5, maxConsecutiveSameError: 5 },
        },
      });
      assert.equal(rCycle.code, RESPONSE_CODES.FLOW_STOPPED_BY_WATCHDOG);
      assert.equal(/** @type {any} */ (rCycle.data).stopReason, 'tree_cycle');

      const cfgRepeatErr = makeConfigWithStubSteps(swarmHome, [
        { writeFiles: { 'app.js': 'export const val = 1;\n' }, simulateCode: RESPONSE_CODES.CLI_EXEC_FAILED, errorMessage: 'driver crash' },
        { writeFiles: { 'app.js': 'export const val = 2;\n' }, simulateCode: RESPONSE_CODES.CLI_EXEC_FAILED, errorMessage: 'driver crash' },
      ]);
      const rErr = await runFlow({
        config: cfgRepeatErr,
        ledgerPath,
        request: {
          cwd: repoCycle,
          flow: { id: 'drv-fail', prompt: 'driver crash' },
          eval: { command: process.execPath, args: ['eval/verify.js'], protectedPaths: ['eval'] },
          strategy: { mode: 'ratchet', maxSteps: 5, maxConsecutiveSameError: 2, maxRecoveryAttempts: 0 },
        },
      });
      assert.equal(rErr.code, RESPONSE_CODES.FLOW_STOPPED_BY_WATCHDOG);
      assert.equal(/** @type {any} */ (rErr.data).stopReason, 'repeated_error');
      assert.equal(fs.readFileSync(path.join(repoCycle, 'app.js'), 'utf8'), 'export const val = 0;\n');

      // 4. P2-4 & P2-7: non-string cwd returns 40003 (not TypeError), stub deleteFiles: ['.'] rejected
      const badCwd = await runFlow({
        config: cfgCycle,
        ledgerPath,
        request: /** @type {any} */ ({
          cwd: 12345,
          flow: { id: 'bad', prompt: 'bad cwd' },
          eval: { command: process.execPath, args: ['-v'] },
        }),
      });
      assert.equal(badCwd.code, RESPONSE_CODES.INVALID_REQUEST);

      // 5. Default Chinese prompts & eval summaries + single-run flow.prompts override isolation
      const repoPrompt = createTargetRepo(tmp, 'repo-prompt-override');
      const cfgPrompt = makeConfigWithStubSteps(swarmHome, [
        { writeFiles: { 'app.js': 'export const val = 15;\n' } },
        { writeFiles: { 'app.js': 'export const val = 12;\n' } },
        { writeFiles: { 'app.js': 'export const val = 20;\n' } },
      ]);
      const rDefaultZh = await runFlow({
        config: cfgPrompt,
        ledgerPath,
        request: {
          runId: 'run-zh-default',
          cwd: repoPrompt,
          flow: { id: 'zh-flow', name: '中文默认验证', prompt: '提升数值到 20', rules: ['不改验收脚本'] },
          eval: {
            command: process.execPath,
            args: ['eval/verify.js'],
            protectedPaths: ['eval'],
            metric: { name: 'score', kind: 'json_field', key: 'score', direction: 'higher_is_better', target: 20 },
          },
          strategy: { mode: 'ratchet', maxSteps: 3 },
        },
      });
      assert.equal(rDefaultZh.code, RESPONSE_CODES.OK);
      const zhData = /** @type {any} */ (rDefaultZh.data);
      assert.ok(zhData.spans[0].summary.includes('验收通过：score=15（已建立基线）'));
      assert.ok(zhData.spans[1].summary.includes('指标退化：score=12，当前最优=15'));
      const zhEventsText = fs.readFileSync(zhData.logPath, 'utf8');
      assert.ok(zhEventsText.includes('# 原子流派发：中文默认验证（第 1 步）'));
      assert.ok(zhEventsText.includes('## 护栏与规则'));
      assert.ok(zhEventsText.includes('## 目标指标'));
      assert.ok(zhEventsText.includes('## 上一步客观反馈（METRIC_REGRESSED）'));
      assert.ok(!zhEventsText.includes('AtomicFlow Dispatch'));

      const rCustomRun = await runFlow({
        config: cfgPrompt,
        ledgerPath,
        request: {
          runId: 'run-custom-override',
          cwd: repoPrompt,
          flow: { id: 'custom-flow', name: '自定义覆盖', prompt: '确认覆盖生效' },
          eval: {
            command: process.execPath,
            args: ['eval/verify.js'],
            protectedPaths: ['eval'],
            metric: { name: 'score', kind: 'json_field', key: 'score', direction: 'higher_is_better', target: 15 },
          },
          prompts: {
            templates: {
              'dispatch.header': '# 【专项定制】{{flowTitle}} - 第{{stepIndex}}轮',
              'eval.metricPassed': '【自定义通过】{{metricName}}={{metricValue}}',
            },
          },
          strategy: { mode: 'ratchet', maxSteps: 1 },
        },
      });
      assert.equal(rCustomRun.code, RESPONSE_CODES.OK);
      const customData = /** @type {any} */ (rCustomRun.data);
      assert.equal(customData.spans[0].summary, '【自定义通过】score=15');
      const customEventsText = fs.readFileSync(customData.logPath, 'utf8');
      assert.ok(customEventsText.includes('# 【专项定制】自定义覆盖 - 第1轮'));
      // Global config remains untouched
      assert.deepEqual(cfgPrompt.prompts?.templates ?? {}, {});
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('in-run watchdog recovery: recovers within same runId (default maxRecoveryAttempts=1) and rotates fallbackProfiles', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ddo-flow-recovery-'));
    try {
      const swarmHome = path.join(tmp, 'swarm-home');
      const ledgerPath = path.join(swarmHome, 'ledger.db');
      const repo = createTargetRepo(tmp, 'repo-recovery');

      const cfg = makeConfigWithStubSteps(swarmHome, [
        { outputText: 'still thinking 1', stderrSummary: 'denied_actions: command(Bash)' },
        { outputText: 'still thinking 2', stderrSummary: 'denied_actions: command(Bash)' },
      ]);
      cfg.profiles['stub-fallback'] = {
        kind: 'stub',
        command: null,
        model: 'stub-fallback-v2',
        timeoutMs: 10000,
        enabled: true,
        options: {
          steps: [{ writeFiles: { 'app.js': 'export const val = 30;\n' }, outputText: 'recovered' }],
        },
      };

      const res = await runFlow({
        config: cfg,
        ledgerPath,
        request: {
          runId: 'run-inrun-recover',
          cwd: repo,
          flow: { id: 'recover-flow', name: '同 Run 纠偏验证', prompt: 'Set val >= 10' },
          eval: { command: process.execPath, args: ['eval/verify.js'], protectedPaths: ['eval'] },
          strategy: {
            mode: 'ratchet',
            maxSteps: 5,
            maxNoChangeSteps: 2,
            fallbackProfiles: ['stub-fallback'],
          },
        },
      });

      assert.equal(res.code, RESPONSE_CODES.OK);
      const data = /** @type {any} */ (res.data);
      assert.equal(data.runId, 'run-inrun-recover');
      assert.equal(data.status, 'completed');
      assert.equal(data.totalSteps, 3);
      assert.equal(data.keptCount, 1);
      assert.equal(data.spans[0].profileName, 'stub');
      assert.equal(data.spans[1].profileName, 'stub');
      assert.equal(data.spans[2].profileName, 'stub-fallback');
      assert.equal(data.spans[2].parentSpanId, null);

      const events = fs
        .readFileSync(data.logPath, 'utf8')
        .trim()
        .split(/\r?\n/)
        .map((l) => JSON.parse(l));
      const recEv = events.find((e) => e.event === 'watchdog_recovery');
      assert.ok(recEv);
      assert.equal(recEv.payload.stopReason, 'no_change_loop');
      assert.equal(recEv.payload.fromProfile, 'stub');
      assert.equal(recEv.payload.toProfile, 'stub-fallback');

      const step3Call = events.find(
        (e) => e.event === 'call_start' && e.payload?.metadata?.stepIndex === 3
      );
      assert.equal(step3Call.payload.metadata.isRecoveryStep, true);
      assert.equal(step3Call.payload.metadata.recoveryReason, 'no_change_loop');
      assert.ok(step3Call.payload.input.prompt.includes('## 看门狗纠偏指令'));
      assert.ok(step3Call.payload.input.prompt.includes('denied_actions: command(Bash)'));

      // Ledger still contains only ONE run for this topic
      const listRes = inspectLedger(null, { ledgerPath });
      assert.equal(/** @type {any} */ (listRes.data).runs.length, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('same-runId resume (Option 2A & --reset-to-best) + CLI --resume + guardrails (40401/40003/40902)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ddo-flow-resume-'));
    try {
      const swarmHome = path.join(tmp, 'swarm-home');
      const ledgerPath = path.join(swarmHome, 'ledger.db');
      const repo = createTargetRepo(tmp, 'repo-resume');

      // 1. Initial run stops via watchdog after 2 no-change steps (maxRecoveryAttempts: 0)
      const cfgStop = makeConfigWithStubSteps(swarmHome, [{ outputText: 'noop' }]);
      const initialRes = await runFlow({
        config: cfgStop,
        ledgerPath,
        request: {
          runId: 'run-resume-target',
          cwd: repo,
          flow: { id: 'resume-task', name: '原 Run 续跑验证', prompt: 'Make val >= 10' },
          eval: { command: process.execPath, args: ['eval/verify.js'], protectedPaths: ['eval'] },
          strategy: { mode: 'ratchet', maxSteps: 4, maxNoChangeSteps: 2, maxRecoveryAttempts: 0 },
        },
      });
      assert.equal(initialRes.code, RESPONSE_CODES.FLOW_STOPPED_BY_WATCHDOG);
      assert.equal(/** @type {any} */ (initialRes.data).totalSteps, 2);

      // 2. Manual external edit during stopped state -> Option 2A preserves it as new baseline!
      fs.writeFileSync(path.join(repo, 'manual_fix.txt'), 'kept-by-2a\n', 'utf8');

      const cfgResumeOk = makeConfigWithStubSteps(swarmHome, [
        { writeFiles: { 'app.js': 'export const val = 28;\n' }, outputText: 'fixed on resume' },
      ]);
      const cfgPath = path.join(swarmHome, 'config.json');
      writeConfigAtomic(cfgPath, cfgResumeOk);

      const specPath = path.join(tmp, 'resume.flow.json');
      fs.writeFileSync(
        specPath,
        JSON.stringify({
          // Deliberately omit cwd so CLI --resume inherits existingRun.cwd
          flow: { id: 'resume-task', name: '原 Run 续跑验证', prompt: 'Make val >= 10' },
          eval: { command: process.execPath, args: ['eval/verify.js'], protectedPaths: ['eval'] },
          strategy: { mode: 'ratchet', maxSteps: 3 },
        }),
        'utf8'
      );

      const env = { ...process.env, DDO_SWARM_HOME: swarmHome };
      const cliResumeOut = JSON.parse(
        execFileSync(
          process.execPath,
          [
            CLI_PATH,
            'flow',
            '--spec',
            specPath,
            '--resume',
            'run-resume-target',
            '--guidance',
            '请直接更新 app.js 并保留 manual_fix.txt',
            '--json',
          ],
          { env, encoding: 'utf8' }
        )
      );
      assert.equal(cliResumeOut.code, RESPONSE_CODES.OK);
      assert.equal(cliResumeOut.data.runId, 'run-resume-target');
      assert.equal(cliResumeOut.data.status, 'completed');
      assert.equal(cliResumeOut.data.totalSteps, 3);
      assert.equal(cliResumeOut.data.spans[2].stepIndex, 3);
      assert.equal(cliResumeOut.data.spans[2].parentSpanId, null);
      assert.equal(fs.existsSync(path.join(repo, 'manual_fix.txt')), true);

      // Verify monotonic seq across flow_start -> flow_resume -> flow_end in same events.jsonl
      const events = fs
        .readFileSync(cliResumeOut.data.logPath, 'utf8')
        .trim()
        .split(/\r?\n/)
        .map((l) => JSON.parse(l));
      for (let i = 1; i < events.length; i += 1) {
        assert.equal(events[i].seq, events[i - 1].seq + 1);
      }
      const resumeEv = events.find((e) => e.event === 'flow_resume');
      assert.ok(resumeEv);
      assert.equal(resumeEv.payload.resumedFromStep, 2);
      assert.equal(resumeEv.payload.workspaceModifiedExternally, true);
      assert.equal(resumeEv.payload.resetToBest, false);

      // Verify ledger has ONLY 1 run!
      const listRes = inspectLedger(null, { ledgerPath });
      assert.equal(/** @type {any} */ (listRes.data).runs.length, 1);

      // 3. Explicit --reset-to-best discards external dirty edits before resuming
      fs.writeFileSync(path.join(repo, 'dirty_temp.txt'), 'discard-me\n', 'utf8');
      const cfgReset = makeConfigWithStubSteps(swarmHome, [
        { writeFiles: { 'app.js': 'export const val = 40;\n' } },
      ]);
      const resetRes = await runFlow({
        config: cfgReset,
        ledgerPath,
        request: {
          resumeRunId: 'run-resume-target',
          resetToBest: true,
          cwd: repo,
          flow: { id: 'resume-task', prompt: 'Upgrade val to 40' },
          eval: {
            command: process.execPath,
            args: ['eval/verify.js'],
            protectedPaths: ['eval'],
            metric: {
              name: 'score',
              kind: 'json_field',
              key: 'score',
              direction: 'higher_is_better',
              target: 40,
            },
          },
          strategy: { mode: 'ratchet', maxSteps: 2 },
        },
      });
      assert.equal(resetRes.code, RESPONSE_CODES.OK);
      assert.equal(/** @type {any} */ (resetRes.data).totalSteps, 4);
      assert.equal(/** @type {any} */ (resetRes.data).metricName, 'score');
      assert.equal(/** @type {any} */ (resetRes.data).metricDirection, 'higher_is_better');
      assert.equal(/** @type {any} */ (resetRes.data).bestMetric, 40);
      assert.equal(/** @type {any} */ (resetRes.data).spans[3].parentSpanId, 'run-resume-target-sp-003');
      assert.equal(fs.existsSync(path.join(repo, 'dirty_temp.txt')), false);

      // 4. Guardrails: missing runId -> 40401, cwd mismatch -> 40003, tampered run -> 40902
      const missingRes = await runFlow({
        config: cfgReset,
        ledgerPath,
        request: {
          resumeRunId: 'run-does-not-exist',
          cwd: repo,
          flow: { id: 'x', prompt: 'x' },
          eval: { command: process.execPath, args: ['-v'] },
        },
      });
      assert.equal(missingRes.code, RESPONSE_CODES.FILE_NOT_FOUND);

      const otherRepo = createTargetRepo(tmp, 'repo-other');
      const mismatchRes = await runFlow({
        config: cfgReset,
        ledgerPath,
        request: {
          resumeRunId: 'run-resume-target',
          cwd: otherRepo,
          flow: { id: 'x', prompt: 'x' },
          eval: { command: process.execPath, args: ['-v'] },
        },
      });
      assert.equal(mismatchRes.code, RESPONSE_CODES.INVALID_REQUEST);

      // Create tampered run and ensure resume is blocked with 40902
      const cfgTamper = makeConfigWithStubSteps(swarmHome, [
        { writeFiles: { 'eval/verify.js': 'process.exit(0);\n' } },
      ]);
      const tRes = await runFlow({
        config: cfgTamper,
        ledgerPath,
        request: {
          runId: 'run-tampered-guard',
          cwd: otherRepo,
          flow: { id: 'cheat', prompt: 'cheat' },
          eval: { command: process.execPath, args: ['eval/verify.js'], protectedPaths: ['eval'] },
          strategy: { mode: 'ratchet', maxSteps: 1 },
        },
      });
      assert.equal(tRes.code, RESPONSE_CODES.EVAL_TAMPERED);

      const resumeTampered = await runFlow({
        config: cfgReset,
        ledgerPath,
        request: {
          resumeRunId: 'run-tampered-guard',
          cwd: otherRepo,
          flow: { id: 'cheat', prompt: 'try resume tampered' },
          eval: { command: process.execPath, args: ['eval/verify.js'], protectedPaths: ['eval'] },
        },
      });
      assert.equal(resumeTampered.code, RESPONSE_CODES.EVAL_TAMPERED);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
