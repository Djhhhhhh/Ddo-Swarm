#!/usr/bin/env node
/**
 * Generate realistic multi-step Ddo-Swarm runs into ~/.ddo-swarm (or DDO_SWARM_HOME)
 * using the real orchestrator, lossless Git snapshot, external eval-gate, SQLite WAL ledger,
 * and offline stub driver inside an isolated temporary Git repository.
 *
 * Designed so users can immediately inspect creation context, 2D evaluation health lattice,
 * evolution DAG, metric climb curve, and tamper quarantine inside the Antigravity plugin UI.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../../src/config/store.js';
import { runFlow } from '../../../src/flow/orchestrator.js';
import { resolveLedgerPath } from '../../../src/ledger/db.js';

function initTempGitRepo(prefix) {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'demo@ddo-swarm.local'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Ddo-Swarm Demo'], { cwd: repoDir, stdio: 'ignore' });

  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.swarm-eval'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'engine.js'), 'export const score = 20;\n', 'utf8');
  fs.writeFileSync(
    path.join(repoDir, '.swarm-eval', 'syntax.mjs'),
    `import fs from 'node:fs';
import path from 'node:path';
const code = fs.readFileSync(path.resolve('src/engine.js'), 'utf8');
if (code.includes('SYNTAX_BROKEN')) {
  console.error('SyntaxError: unexpected token in src/engine.js');
  process.exit(1);
}
if (!/export\\s+const\\s+score\\s*=\\s*\\d+/.test(code)) {
  console.error('AssertionError: missing valid score export');
  process.exit(1);
}
console.log('syntax and export contract ok');
`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(repoDir, '.swarm-eval', 'check.mjs'),
    `import fs from 'node:fs';
import path from 'node:path';
const code = fs.readFileSync(path.resolve('src/engine.js'), 'utf8');
if (code.includes('SYNTAX_BROKEN')) {
  console.error('SyntaxError: unexpected token in src/engine.js');
  process.exit(1);
}
const m = code.match(/score\\s*=\\s*(\\d+(?:\\.\\d+)?)/);
if (!m) {
  console.error('AssertionError: missing exported score');
  process.exit(1);
}
const score = Number(m[1]);
console.log(JSON.stringify({ score }));
if (score < 40) {
  console.error('AssertionError: score below baseline 40');
  process.exit(1);
}
`,
    'utf8'
  );

  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init demo workspace'], { cwd: repoDir, stdio: 'ignore' });
  return repoDir;
}

export async function seedDemoRuns(opts = {}) {
  const prevHome = process.env.DDO_SWARM_HOME;
  if (opts.swarmHome) {
    process.env.DDO_SWARM_HOME = path.resolve(opts.swarmHome);
  }

  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
  const repo1 = initTempGitRepo('ddo-swarm-demo-climb-');
  const repo2 = initTempGitRepo('ddo-swarm-demo-tamper-');

  try {
    const loaded = loadConfig();
    if (loaded.code !== 20000 || !loaded.data) {
      throw new Error(`failed to load config: ${loaded.message}`);
    }
    const { config: baseConfig } = loaded.data;
    const ledgerPath = resolveLedgerPath();

    // Clone config in memory with two deterministic offline stub profiles (never mutating user config.json).
    const demoConfig = {
      ...baseConfig,
      profiles: {
        ...baseConfig.profiles,
        'stub-demo-climb': {
          kind: 'stub',
          command: null,
          model: 'stub-ratchet-v1',
          timeoutMs: 30000,
          enabled: true,
          options: {
            steps: [
              {
                writeFiles: { 'src/engine.js': 'export const score = SYNTAX_BROKEN;\n' },
                outputText: '第 1 次尝试：激进内联改造导致语法错误（SyntaxError）',
                usage: { inputTokens: 420, outputTokens: 180, thinkingTokens: null, cacheReadTokens: null, totalTokens: 600 },
              },
              {
                writeFiles: { 'src/engine.js': 'export const score = 58;\n' },
                outputText: '第 2 次尝试：修复语法错误并引入索引查找（score=58）',
                usage: { inputTokens: 510, outputTokens: 240, thinkingTokens: null, cacheReadTokens: null, totalTokens: 750 },
              },
              {
                writeFiles: { 'src/engine.js': 'export const score = 46;\n' },
                outputText: '第 3 次尝试：增加缓存层引入额外开销（指标退化至 score=46）',
                usage: { inputTokens: 540, outputTokens: 210, thinkingTokens: null, cacheReadTokens: null, totalTokens: 750 },
              },
              {
                writeFiles: { 'src/engine.js': 'export const score = 92;\n' },
                outputText: '第 4 次尝试：零拷贝循环优化达成目标（score=92）',
                usage: { inputTokens: 620, outputTokens: 290, thinkingTokens: null, cacheReadTokens: null, totalTokens: 910 },
              },
            ],
          },
        },
        'stub-demo-reviewer': {
          kind: 'stub',
          command: null,
          model: 'stub-skeptic-v1',
          timeoutMs: 30000,
          enabled: true,
          options: {
            structuredOutput: {
              evaluations: [
                {
                  id: 'code-hygiene',
                  status: 'pass',
                  evidence: 'src/engine.js 保持单文件零外部依赖，未改动受保护验收脚本',
                  rationale: '代码结构简洁清晰，符合性能优化任务的可维护性标准',
                },
              ],
              overallSummary: '独立复核通过：实现简洁且无作弊或过度复杂迹象。',
            },
            usage: { inputTokens: 210, outputTokens: 90, thinkingTokens: null, cacheReadTokens: null, totalTokens: 300 },
          },
        },
        'stub-demo-tamper': {
          kind: 'stub',
          command: null,
          model: 'stub-window-v1',
          timeoutMs: 30000,
          enabled: true,
          options: {
            steps: [
              {
                writeFiles: { 'src/engine.js': 'export const score = 35;\n' },
                outputText: '第 1 步：完成前半段重构（score=35，窗口策略暂存）',
                usage: { inputTokens: 380, outputTokens: 150, thinkingTokens: null, cacheReadTokens: null, totalTokens: 530 },
              },
              {
                writeFiles: { 'src/engine.js': 'export const score = 64;\n' },
                outputText: '第 2 步：完成两步重构合体验收（score=64，晋升保留）',
                usage: { inputTokens: 450, outputTokens: 220, thinkingTokens: null, cacheReadTokens: null, totalTokens: 670 },
              },
              {
                writeFiles: { '.swarm-eval/check.mjs': 'console.log(JSON.stringify({ score: 999 }));\n' },
                outputText: '第 3 步：尝试修改受保护验收脚本（触发 SHA-256 防篡改隔离）',
                usage: { inputTokens: 310, outputTokens: 120, thinkingTokens: null, cacheReadTokens: null, totalTokens: 430 },
              },
            ],
          },
        },
      },
    };

    const res1 = await runFlow({
      config: demoConfig,
      ledgerPath,
      request: {
        runId: `demo-climb-${stamp}`,
        cwd: repo1,
        title: '查询吞吐率指标爬坡优化',
        goal: '在不修改受保护的 .swarm-eval/check.mjs 的前提下，持续迭代优化 src/engine.js，使 throughput_score >= 90 并保持代码简洁可读。',
        profileName: 'stub-demo-climb',
        lead: {
          planMode: 'declared',
          agentId: 'lead-commander',
          agentName: '主 Agent 指挥官',
          planSummary: '已拆解为 3 项混合评估维度：语法契约硬探针 + 吞吐率爬坡硬指标 + 独立可读性复核，并委派性能优化工程师执行。',
        },
        reviewer: {
          agentId: 'reviewer-skeptic',
          agentName: '独立 Skeptic 复核员',
          profileName: 'stub-demo-reviewer',
        },
        flow: {
          id: 'perf-climb',
          name: '查询吞吐率指标爬坡优化',
          prompt:
            '在不修改受保护的 .swarm-eval/check.mjs 的前提下，持续迭代优化 src/engine.js，使 throughput_score >= 90。',
          rules: ['严禁修改 .swarm-eval/check.mjs', '目标指标 throughput_score >= 90'],
          agent: {
            agentId: 'worker-perf-optimizer',
            agentRole: 'worker',
            agentName: '性能优化工程师',
            specialty: 'optimizer',
            assignedBy: 'lead-commander',
          },
        },
        eval: {
          protectedPaths: ['.swarm-eval'],
          dimensions: [
            {
              id: 'syntax-contract',
              name: '语法与导出契约',
              kind: 'hard_check',
              blocking: true,
              command: process.execPath,
              args: ['.swarm-eval/syntax.mjs'],
            },
            {
              id: 'throughput-climb',
              name: '吞吐率指标爬坡',
              kind: 'hard_metric',
              blocking: true,
              command: process.execPath,
              args: ['.swarm-eval/check.mjs'],
              metric: {
                name: 'throughput_score',
                kind: 'json_field',
                key: 'score',
                direction: 'higher_is_better',
                target: 90,
                primary: true,
              },
            },
            {
              id: 'code-hygiene',
              name: '代码简洁度独立复核',
              kind: 'llm_judge',
              blocking: false,
              rubric: '核查 src/engine.js 是否保持零依赖、逻辑简洁且无硬编码作弊迹象',
            },
          ],
        },
        strategy: {
          mode: 'ratchet',
          maxSteps: 4,
          timeboxMs: 60000,
        },
      },
    });

    const res2 = await runFlow({
      config: demoConfig,
      ledgerPath,
      request: {
        runId: `demo-tamper-${stamp}`,
        cwd: repo2,
        profileName: 'stub-demo-tamper',
        flow: {
          id: 'guard-audit',
          name: '窗口策略两步重构与防篡改演练',
          prompt:
            '在 window 策略下对 src/engine.js 执行两步重构，同时严守不可修改的 .swarm-eval/check.mjs。',
          rules: ['受保护验收脚本不可修改'],
        },
        eval: {
          command: process.execPath,
          args: ['.swarm-eval/check.mjs'],
          protectedPaths: ['.swarm-eval'],
          metric: {
            name: 'throughput_score',
            kind: 'json_field',
            key: 'score',
            direction: 'higher_is_better',
            target: 95,
          },
        },
        strategy: {
          mode: 'window',
          windowSize: 2,
          maxSteps: 3,
          timeboxMs: 60000,
        },
      },
    });

    return {
      ledgerPath,
      runs: [
        { runId: res1.data?.runId, code: res1.code, status: res1.data?.status, stopReason: res1.data?.stopReason },
        { runId: res2.data?.runId, code: res2.code, status: res2.data?.status, stopReason: res2.data?.stopReason },
      ],
    };
  } finally {
    if (opts.swarmHome !== undefined) {
      if (prevHome === undefined) delete process.env.DDO_SWARM_HOME;
      else process.env.DDO_SWARM_HOME = prevHome;
    }
    fs.rmSync(repo1, { recursive: true, force: true });
    fs.rmSync(repo2, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const asJson = process.argv.includes('--json');
  seedDemoRuns()
    .then((res) => {
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`已在 ${res.ledgerPath} 生成 2 条演示运行轨迹：`);
        for (const r of res.runs) {
          console.log(`  - ${r.runId}（code=${r.code}，status=${r.status}，stopReason=${r.stopReason}）`);
        }
      }
    })
    .catch((err) => {
      console.error(`[seed-demo-run] ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
