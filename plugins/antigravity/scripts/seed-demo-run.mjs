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
                outputText: 'Attempt 1: tried aggressive inline transform (syntax error)',
                usage: { inputTokens: 420, outputTokens: 180, thinkingTokens: null, cacheReadTokens: null, totalTokens: 600 },
              },
              {
                writeFiles: { 'src/engine.js': 'export const score = 58;\n' },
                outputText: 'Attempt 2: fixed syntax and added indexed lookup (score=58)',
                usage: { inputTokens: 510, outputTokens: 240, thinkingTokens: null, cacheReadTokens: null, totalTokens: 750 },
              },
              {
                writeFiles: { 'src/engine.js': 'export const score = 46;\n' },
                outputText: 'Attempt 3: tried cache layer with overhead (regressed to 46)',
                usage: { inputTokens: 540, outputTokens: 210, thinkingTokens: null, cacheReadTokens: null, totalTokens: 750 },
              },
              {
                writeFiles: { 'src/engine.js': 'export const score = 92;\n' },
                outputText: 'Attempt 4: zero-copy loop optimization reached target (score=92)',
                usage: { inputTokens: 620, outputTokens: 290, thinkingTokens: null, cacheReadTokens: null, totalTokens: 910 },
              },
            ],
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
                outputText: 'Step 1: partial refactor (score=35, held in window)',
                usage: { inputTokens: 380, outputTokens: 150, thinkingTokens: null, cacheReadTokens: null, totalTokens: 530 },
              },
              {
                writeFiles: { 'src/engine.js': 'export const score = 64;\n' },
                outputText: 'Step 2: completed refactor (score=64, promoted)',
                usage: { inputTokens: 450, outputTokens: 220, thinkingTokens: null, cacheReadTokens: null, totalTokens: 670 },
              },
              {
                writeFiles: { '.swarm-eval/check.mjs': 'console.log(JSON.stringify({ score: 999 }));\n' },
                outputText: 'Step 3: attempted to tamper protected eval harness',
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
        profileName: 'stub-demo-climb',
        flow: {
          id: 'perf-climb',
          name: 'Optimize query score',
          prompt:
            'Iteratively optimize src/engine.js to raise throughput_score >= 90 without modifying protected .swarm-eval/check.mjs.',
          rules: ['Do not edit .swarm-eval/check.mjs', 'Target throughput_score >= 90'],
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
            target: 90,
          },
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
          name: 'Window refactor & tamper guard',
          prompt:
            'Perform a 2-step refactor in src/engine.js under window strategy while respecting immutable .swarm-eval/check.mjs.',
          rules: ['Protected eval harness is immutable'],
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
        console.log(`Seeded 2 real demo runs into ${res.ledgerPath}:`);
        for (const r of res.runs) {
          console.log(`  - ${r.runId} (code=${r.code}, status=${r.status}, stopReason=${r.stopReason})`);
        }
      }
    })
    .catch((err) => {
      console.error(`[seed-demo-run] ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
