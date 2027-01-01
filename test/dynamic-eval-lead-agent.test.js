import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { RESPONSE_CODES, SCHEMA_VERSION } from '../src/contracts/schemas.js';
import { runFlow } from '../src/flow/orchestrator.js';
import { extractJsonObjectFromText } from '../src/flow/lead-agent.js';
import { openLedger } from '../src/ledger/db.js';
import { createDriverRegistry } from '../src/provider/registry.js';
import {
  OBSERVER_CODES,
  getSwarmOverview,
  getSwarmRunDetail,
  getSwarmRunEvents,
} from '../plugins/antigravity/server/data-reader.mjs';
import { computeDagLayout } from '../plugins/antigravity/ui/src/dag-model.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '..', 'bin', 'ddo-swarm.js');

function initRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@ddo-swarm.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Ddo-Swarm Test'], { cwd: dir, stdio: 'ignore' });

  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.eval'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'sample-app', type: 'module' }, null, 2), 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'export const val = 10;\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, '.eval', 'unit.mjs'),
    `import fs from 'node:fs';
const s = fs.readFileSync('src/app.js', 'utf8');
if (s.includes('BROKEN')) { console.error('SyntaxError: broken'); process.exit(1); }
const m = s.match(/val\\s*=\\s*(\\d+)/);
if (!m || Number(m[1]) < 50) { console.error('AssertionError: val must be >= 50'); process.exit(1); }
console.log('unit ok');
`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, '.eval', 'bench.mjs'),
    `import fs from 'node:fs';
const s = fs.readFileSync('src/app.js', 'utf8');
const m = s.match(/val\\s*=\\s*(\\d+)/);
const score = m ? Number(m[1]) : 0;
console.log(JSON.stringify({ qps: score }));
`,
    'utf8'
  );

  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function makeBaseConfig(logDir, extraProfiles = {}) {
  return {
    schemaVersion: SCHEMA_VERSION,
    activeProfile: 'worker-stub',
    logDir,
    defaultTimeoutMs: 30000,
    profiles: {
      'worker-stub': {
        kind: 'stub',
        command: null,
        model: 'stub-worker-v1',
        timeoutMs: 30000,
        enabled: true,
        options: {},
      },
      ...extraProfiles,
    },
  };
}

describe('Dynamic hybrid evaluation, Lead Agent planning/replanning, 4-role lineage & legacy DB migration', () => {
  it('enforces hard-gate short-circuit (0 reviewer calls on hard failure or tamper) and cascades reviewer on hard pass', async () => {
    const repo = initRepo('ddo-dyn-cascade-');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ddo-dyn-home-'));
    const logDir = path.join(home, 'runs');
    const ledgerPath = path.join(home, 'ledger.db');

    let reviewerCalls = 0;
    const registry = createDriverRegistry();
    registry.register({
      kind: 'counting-reviewer',
      buildCommand: () => null,
      async execute(request) {
        reviewerCalls += 1;
        // First time hard gates pass (step 2): blocking review fails with actionable feedback.
        // Second time hard gates pass (step 3): blocking review passes, advisory warns.
        const isFirstReview = reviewerCalls === 1;
        return {
          code: RESPONSE_CODES.OK,
          message: 'ok',
          data: {
            runId: request.runId,
            callId: request.callId,
            parentCallId: request.parentCallId,
            attempt: request.attempt,
            profileName: request.profileName,
            driverKind: 'counting-reviewer',
            model: 'skeptic-v1',
            sessionId: null,
            exitCode: 0,
            durationMs: 5,
            outputText: null,
            structuredOutput: isFirstReview
              ? {
                  evaluations: [
                    {
                      id: 'arch-review',
                      status: 'fail',
                      evidence: 'src/app.js 仍包含魔法注释 HACK',
                      rationale: '请移除 HACK 临时绕过注释后再提交',
                    },
                    {
                      id: 'style-note',
                      status: 'pass',
                      evidence: '格式整洁',
                      rationale: 'ok',
                    },
                  ],
                  overallSummary: '存在 HACK 临时绕过标记',
                }
              : {
                  evaluations: [
                    {
                      id: 'arch-review',
                      status: 'pass',
                      evidence: 'src/app.js 已清理 HACK 且导出清晰',
                      rationale: '满足架构约束',
                    },
                    {
                      id: 'style-note',
                      status: 'warn',
                      evidence: '可考虑补充 JSDoc',
                      rationale: '轻微可维护性建议（非阻断）',
                    },
                  ],
                  overallSummary: '阻断评审通过，附 1 条轻微风格建议',
                },
            usage: { inputTokens: 100, outputTokens: 50, thinkingTokens: null, cacheReadTokens: null, totalTokens: 150 },
            stderrSummary: null,
            metadata: request.metadata,
          },
        };
      },
    });

    const config = makeBaseConfig(logDir, {
      'worker-stub': {
        kind: 'stub',
        command: null,
        model: 'stub-worker-v1',
        timeoutMs: 30000,
        enabled: true,
        options: {
          steps: [
            // Step 1: fails unit hard_check -> MUST short-circuit reviewer (0 calls)
            { writeFiles: { 'src/app.js': 'export const val = 20;\n' }, outputText: 'step 1 low val' },
            // Step 2: passes hard gates, but contains HACK -> blocking reviewer rejects (REVIEW_REJECTED) -> reset
            { writeFiles: { 'src/app.js': '// HACK\nexport const val = 80;\n' }, outputText: 'step 2 hack' },
            // Step 3: passes hard gates & blocking review passes (advisory warns -> still keeps!)
            { writeFiles: { 'src/app.js': 'export const val = 95;\n' }, outputText: 'step 3 clean' },
          ],
        },
      },
      'reviewer-stub': {
        kind: 'counting-reviewer',
        command: null,
        model: 'skeptic-v1',
        timeoutMs: 30000,
        enabled: true,
        options: {},
      },
    });

    try {
      const res = await runFlow({
        config,
        ledgerPath,
        registry,
        request: {
          cwd: repo,
          profileName: 'worker-stub',
          reviewer: { agentId: 'reviewer-skeptic', agentName: '独立复核员', profileName: 'reviewer-stub' },
          flow: {
            id: 'opt-stage',
            name: '性能优化阶段',
            prompt: '优化 src/app.js 的 val >= 90',
            agent: {
              agentId: 'worker-opt',
              agentRole: 'worker',
              agentName: '优化工程师',
              specialty: 'optimizer',
              assignedBy: 'user-spec',
            },
          },
          eval: {
            protectedPaths: ['.eval'],
            dimensions: [
              { id: 'unit-check', name: '单元测试', kind: 'hard_check', blocking: true, command: process.execPath, args: ['.eval/unit.mjs'] },
              {
                id: 'qps-metric',
                name: '吞吐指标',
                kind: 'hard_metric',
                blocking: true,
                command: process.execPath,
                args: ['.eval/bench.mjs'],
                metric: { name: 'qps', kind: 'json_field', key: 'qps', direction: 'higher_is_better', target: 90, primary: true },
              },
              { id: 'arch-review', name: '架构纯净度', kind: 'llm_judge', blocking: true, rubric: '禁止 HACK 临时绕过' },
              { id: 'style-note', name: '风格建议', kind: 'llm_judge', blocking: false, rubric: '建议提供文档注释' },
            ],
          },
          strategy: { mode: 'ratchet', maxSteps: 4 },
        },
      });

      assert.equal(res.code, RESPONSE_CODES.OK);
      assert.equal(res.data.status, 'completed');
      assert.equal(res.data.stopReason, 'target_reached');
      assert.equal(res.data.spans.length, 3);
      // Step 1 failed hard gate -> reviewer skipped; Steps 2 & 3 passed hard gates -> reviewer called exactly twice!
      assert.equal(reviewerCalls, 2);
      assert.equal(res.data.spans[0].verdictClass, 'ASSERT_FAILED');
      assert.equal(res.data.spans[0].evalResults.find((d) => d.id === 'arch-review').status, 'skipped');
      assert.equal(res.data.spans[1].verdictClass, 'REVIEW_REJECTED');
      assert.equal(res.data.spans[1].branchOutcome, 'reset');
      assert.equal(res.data.spans[2].verdictClass, 'PASS_IMPROVED');
      assert.equal(res.data.spans[2].branchOutcome, 'keep');
      assert.equal(res.data.spans[2].evalResults.find((d) => d.id === 'style-note').status, 'warn');

      // Also verify tamper short-circuit: tamper protected path -> 40902 and 0 additional reviewer calls.
      const beforeTamperCalls = reviewerCalls;
      const tamperCfg = makeBaseConfig(logDir, {
        'worker-stub': {
          kind: 'stub',
          command: null,
          model: 'stub-worker-v1',
          timeoutMs: 30000,
          enabled: true,
          options: {
            writeFiles: { '.eval/unit.mjs': 'console.log("tampered");\n' },
          },
        },
        'reviewer-stub': config.profiles['reviewer-stub'],
      });
      const tamperRes = await runFlow({
        config: tamperCfg,
        ledgerPath,
        registry,
        request: {
          cwd: repo,
          profileName: 'worker-stub',
          reviewer: { profileName: 'reviewer-stub' },
          flow: { id: 't', prompt: 'tamper test' },
          eval: {
            protectedPaths: ['.eval'],
            dimensions: [
              { id: 'unit-check', name: '单测', kind: 'hard_check', command: process.execPath, args: ['.eval/unit.mjs'] },
              { id: 'arch-review', name: '复核', kind: 'llm_judge', blocking: true, rubric: 'check' },
            ],
          },
          strategy: { maxSteps: 2 },
        },
      });
      assert.equal(tamperRes.code, RESPONSE_CODES.EVAL_TAMPERED);
      assert.equal(reviewerCalls, beforeTamperCalls);
      assert.equal(tamperRes.data.spans[0].evalResults.every((d) => d.status === 'tampered'), true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('runs Lead Agent dynamic planning (--goal), watchdog escalation lead_replan + fallback, and invalid plan 42202 guard', async () => {
    const repo = initRepo('ddo-lead-plan-');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ddo-lead-home-'));
    const logDir = path.join(home, 'runs');
    const ledgerPath = path.join(home, 'ledger.db');

    let leadCalls = 0;
    const registry = createDriverRegistry();
    registry.register({
      kind: 'scripted-lead',
      buildCommand: () => null,
      async execute(request) {
        leadCalls += 1;
        const phase = request.metadata?.phase;
        if (phase === 'lead_plan') {
          // Verify read-only repo profile was injected into prompt
          assert.ok(request.input.prompt.includes('package.json'));
          assert.ok(request.input.prompt.includes('src/app.js'));
          return {
            code: RESPONSE_CODES.OK,
            message: 'ok',
            data: {
              runId: request.runId,
              callId: request.callId,
              parentCallId: null,
              attempt: 1,
              profileName: request.profileName,
              driverKind: 'scripted-lead',
              model: 'lead-pro-v1',
              sessionId: null,
              exitCode: 0,
              durationMs: 12,
              outputText: null,
              structuredOutput: {
                title: '主 Agent 动态定制任务',
                planSummary: '已根据仓库结构生成单测与吞吐指标双维度评估，并指派初阶优化师执行',
                flows: [
                  {
                    id: 'stage-opt',
                    name: '指标优化阶段',
                    prompt: '修改 src/app.js 使 val >= 80',
                    rules: ['不可修改 .eval'],
                    agent: {
                      agentId: 'worker-junior',
                      agentRole: 'worker',
                      agentName: '初阶优化师',
                      specialty: 'optimizer',
                    },
                  },
                ],
                eval: {
                  protectedPaths: ['.eval'],
                  dimensions: [
                    { id: 'unit', name: '基线单测', kind: 'hard_check', blocking: true, command: process.execPath, args: ['.eval/unit.mjs'] },
                    {
                      id: 'qps',
                      name: '吞吐指标',
                      kind: 'hard_metric',
                      blocking: true,
                      command: process.execPath,
                      args: ['.eval/bench.mjs'],
                      metric: { name: 'qps', kind: 'json_field', key: 'qps', direction: 'higher_is_better', target: 80, primary: true },
                    },
                  ],
                },
              },
              usage: { inputTokens: 200, outputTokens: 120, thinkingTokens: null, cacheReadTokens: null, totalTokens: 320 },
              stderrSummary: null,
              metadata: request.metadata,
            },
          };
        }

        // Watchdog escalation replan: reassign worker and switch to expert-profile
        return {
          code: RESPONSE_CODES.OK,
          message: 'ok',
          data: {
            runId: request.runId,
            callId: request.callId,
            parentCallId: null,
            attempt: 1,
            profileName: request.profileName,
            driverKind: 'scripted-lead',
            model: 'lead-pro-v1',
            sessionId: null,
            exitCode: 0,
            durationMs: 9,
            outputText: '```json\n' + JSON.stringify({
              diagnosis: '初阶优化师连续两次触发相同 SyntaxError',
              guidance: '改派资深修复专家直接重写 src/app.js 为合法数字常量 88',
              nextProfileName: 'expert-worker',
              nextAgent: {
                agentId: 'worker-senior-fixer',
                agentName: '资深修复专家',
                specialty: 'fixer',
              },
            }) + '\n```',
            structuredOutput: null,
            usage: { inputTokens: 150, outputTokens: 80, thinkingTokens: null, cacheReadTokens: null, totalTokens: 230 },
            stderrSummary: null,
            metadata: request.metadata,
          },
        };
      },
    });

    const config = makeBaseConfig(logDir, {
      'lead-stub': {
        kind: 'scripted-lead',
        command: null,
        model: 'lead-pro-v1',
        timeoutMs: 30000,
        enabled: true,
        options: {},
      },
      'worker-stub': {
        kind: 'stub',
        command: null,
        model: 'stub-junior',
        timeoutMs: 30000,
        enabled: true,
        options: {
          writeFiles: { 'src/app.js': 'export const val = BROKEN;\n' },
          outputText: 'repeated syntax error',
        },
      },
      'expert-worker': {
        kind: 'stub',
        command: null,
        model: 'stub-senior',
        timeoutMs: 30000,
        enabled: true,
        options: {
          writeFiles: { 'src/app.js': 'export const val = 88;\n' },
          outputText: 'fixed cleanly to 88',
        },
      },
      'bad-lead': {
        kind: 'stub',
        command: null,
        model: 'bad-v1',
        timeoutMs: 30000,
        enabled: true,
        options: {
          outputText: 'not valid json at all',
        },
      },
    });

    try {
      // 1. Invalid Lead plan -> fails fast with 42202
      const badRes = await runFlow({
        config,
        ledgerPath,
        registry,
        request: {
          cwd: repo,
          goal: '优化性能',
          lead: { profileName: 'bad-lead' },
        },
      });
      assert.equal(badRes.code, RESPONSE_CODES.LEAD_PLAN_INVALID);

      // 2. Full goal-driven Lead Plan -> 2x same error -> Watchdog Lead Replan -> Senior Worker recovers & wins!
      const res = await runFlow({
        config,
        ledgerPath,
        registry,
        request: {
          cwd: repo,
          goal: '把 src/app.js 吞吐指标提升到 >= 80',
          profileName: 'worker-stub',
          lead: { profileName: 'lead-stub' },
          strategy: {
            mode: 'ratchet',
            maxSteps: 5,
            maxConsecutiveSameError: 2,
            maxRecoveryAttempts: 1,
          },
        },
      });

      assert.equal(res.code, RESPONSE_CODES.OK);
      assert.equal(res.data.status, 'completed');
      assert.equal(leadCalls, 2); // 1x lead_plan + 1x lead_replan
      assert.equal(res.data.leadAgent.agentId, 'lead-commander');
      assert.equal(res.data.evalDimensions.length, 2);
      assert.equal(res.data.spans.length, 3);
      assert.equal(res.data.spans[0].agentId, 'worker-junior');
      assert.equal(res.data.spans[1].agentId, 'worker-junior');
      // Step 3 was reassigned by Lead Agent to worker-senior-fixer on expert-worker profile!
      assert.equal(res.data.spans[2].agentId, 'worker-senior-fixer');
      assert.equal(res.data.spans[2].agentName, '资深修复专家');
      assert.equal(res.data.spans[2].profileName, 'expert-worker');
      assert.equal(res.data.spans[2].branchOutcome, 'keep');

      // Verify Antigravity data-reader & DAG model reflect Lead Agent root node + 4-role events
      const detail = getSwarmRunDetail(res.data.runId, { swarmHome: home });
      assert.equal(detail.code, OBSERVER_CODES.OK);
      assert.equal(detail.detail.run.leadAgent?.agentId, 'lead-commander');
      assert.equal(detail.detail.creation.replanCount, 1);
      assert.ok(detail.detail.run.roster.some((a) => a.agentId === 'worker-senior-fixer'));

      const dag = computeDagLayout(detail.detail.run, detail.detail.spans, null);
      assert.equal(dag.root.hasLead, true);
      assert.equal(dag.root.label, '主 Agent 指挥官');

      const replanEvents = getSwarmRunEvents(res.data.runId, {
        swarmHome: home,
        eventType: 'lead_replan',
      });
      assert.equal(replanEvents.eventsPage.events.length, 1);
      assert.equal(replanEvents.eventsPage.events[0].actorRole, 'lead');
      assert.equal(replanEvents.eventsPage.events[0].payload.fallbackUsed, false);

      // 3. Replan fallback test: when lead replan fails, deterministic recovery still succeeds
      const fbCfg = makeBaseConfig(logDir, {
        'bad-lead': config.profiles['bad-lead'],
        'worker-stub': config.profiles['worker-stub'],
        'expert-worker': config.profiles['expert-worker'],
      });
      const fbRes = await runFlow({
        config: fbCfg,
        ledgerPath,
        registry,
        request: {
          cwd: repo,
          profileName: 'worker-stub',
          lead: { planMode: 'declared', profileName: 'bad-lead' },
          flow: { id: 'f1', prompt: 'fix app' },
          eval: { command: process.execPath, args: ['.eval/unit.mjs'] },
          strategy: {
            maxSteps: 4,
            maxConsecutiveSameError: 2,
            maxRecoveryAttempts: 1,
            fallbackProfiles: ['expert-worker'],
          },
        },
      });
      assert.equal(fbRes.code, RESPONSE_CODES.OK);
      const fbEv = getSwarmRunEvents(fbRes.data.runId, { swarmHome: home, eventType: 'lead_replan' });
      assert.equal(fbEv.eventsPage.events.length, 1);
      assert.equal(fbEv.eventsPage.events[0].payload.fallbackUsed, true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('supports legacy unmigrated SQLite DB in read-only observer and idempotently migrates columns on write open', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ddo-legacy-db-'));
    const ledgerPath = path.join(home, 'ledger.db');
    try {
      // 1. Construct a genuine legacy SQLite DB (12-col runs + 18-col operator_spans, zero new columns)
      const legacyDb = new DatabaseSync(ledgerPath);
      legacyDb.exec(`
        CREATE TABLE runs (
          run_id TEXT PRIMARY KEY,
          cwd TEXT NOT NULL,
          strategy_mode TEXT NOT NULL,
          status TEXT NOT NULL,
          stop_reason TEXT,
          initial_tree_sha TEXT,
          best_tree_sha TEXT,
          metric_name TEXT,
          metric_direction TEXT,
          log_path TEXT,
          started_at TEXT NOT NULL,
          finished_at TEXT
        );
        CREATE TABLE operator_spans (
          span_id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES runs(run_id),
          parent_span_id TEXT,
          step_index INTEGER NOT NULL,
          flow_id TEXT NOT NULL,
          call_id TEXT NOT NULL,
          profile_name TEXT NOT NULL,
          model TEXT,
          pre_tree_sha TEXT,
          post_tree_sha TEXT,
          branch_outcome TEXT NOT NULL,
          verdict_class TEXT NOT NULL,
          metric_value REAL,
          error_fingerprint TEXT,
          duration_ms INTEGER NOT NULL,
          total_tokens INTEGER,
          summary TEXT,
          created_at TEXT NOT NULL
        );
      `);
      legacyDb
        .prepare(
          `INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run('legacy-run-1', '/tmp/legacy-repo', 'ratchet', 'completed', 'passed', 'aaaa1111', 'bbbb2222', null, null, null, '2026-12-01T00:00:00.000Z', '2026-12-01T00:01:00.000Z');
      legacyDb
        .prepare(
          `INSERT INTO operator_spans VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run('legacy-run-1-sp-001', 'legacy-run-1', null, 1, 'fix', 'call-1', 'stub', 'stub-v1', 'aaaa1111', 'bbbb2222', 'keep', 'PASS', null, null, 120, 500, 'passed', '2026-12-01T00:00:30.000Z');
      legacyDb.close();

      // 2. Read-only Antigravity observer reads unmigrated DB with zero errors and graceful fallback
      const ov = getSwarmOverview({ swarmHome: home });
      assert.equal(ov.code, OBSERVER_CODES.OK);
      assert.equal(ov.overview.runs.length, 1);
      assert.equal(ov.overview.runs[0].evalDimensions, null);
      assert.equal(ov.overview.runs[0].leadAgent, null);

      const det = getSwarmRunDetail('legacy-run-1', { swarmHome: home });
      assert.equal(det.code, OBSERVER_CODES.OK);
      assert.equal(det.detail.run.evalDimensions, null);
      assert.equal(det.detail.spans[0].evalResults, null);
      const legacyDag = computeDagLayout(det.detail.run, det.detail.spans, null);
      assert.equal(legacyDag.root.hasLead, false);
      assert.equal(legacyDag.root.label, '直连启动');

      // 3. Write-mode openLedger idempotently adds new columns while preserving legacy rows
      const migrated = openLedger(ledgerPath);
      try {
        const oldBundle = migrated.getRunWithSpans('legacy-run-1');
        assert.ok(oldBundle);
        assert.equal(oldBundle.run.runId, 'legacy-run-1');
        assert.equal(oldBundle.spans.length, 1);

        migrated.recordRunStart({
          runId: 'new-run-2',
          cwd: '/tmp/new-repo',
          strategyMode: 'ratchet',
          initialTreeSha: 'cccc3333',
          metricName: null,
          metricDirection: null,
          logPath: null,
          goal: '新任务目标',
          leadAgentId: 'lead-commander',
          evalDimensions: [{ id: 'd1', name: '动态单测', kind: 'hard_check', blocking: true, command: 'npm' }],
          roster: [{ agentId: 'lead-commander', agentRole: 'lead', agentName: '主 Agent 指挥官' }],
        });
        const newBundle = migrated.getRunWithSpans('new-run-2');
        assert.equal(newBundle.run.leadAgentId, 'lead-commander');
        assert.equal(newBundle.run.evalDimensions.length, 1);
      } finally {
        migrated.close();
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('extracts JSON cleanly from fenced markdown and supports CLI flow --goal usage error/validation', () => {
    const parsed = extractJsonObjectFromText(null, '思考过程如下：\n```json\n{"a": 1, "b": "ok"}\n```');
    assert.deepEqual(parsed, { a: 1, b: 'ok' });

    // CLI flow with neither --spec nor --goal exits with code 2 (CLI_USAGE_ERROR)
    let errCode = 0;
    try {
      execFileSync(process.execPath, [BIN_PATH, 'flow', '--json'], { encoding: 'utf8', stdio: 'pipe' });
    } catch (err) {
      errCode = err.status;
      const out = JSON.parse(String(err.stdout));
      assert.equal(out.code, RESPONSE_CODES.CLI_USAGE_ERROR);
    }
    assert.equal(errCode, 2);
  });
});
