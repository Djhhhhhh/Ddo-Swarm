import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { RESPONSE_CODES } from '../src/contracts/schemas.js';
import { validateFlowRunRequest } from '../src/contracts/validate.js';
import { parseAgyStreamLine } from '../src/provider/drivers/agy-cli.js';
import { captureSnapshot, ensureGitRepo, restoreSnapshot } from '../src/snapshot/git-snap.js';
import {
  computeProtectedDigests,
  extractScalarMetric,
  runEvalGate,
  verifyProtectedDigests,
} from '../src/verifier/eval-gate.js';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function initTempGitRepo(prefix = 'ddo-snap-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
  return dir;
}

describe('Git Seeded GIT_INDEX_FILE lossless snapshot & restore', () => {
  it('captures & restores tracked, staged, untracked files without polluting staging or .gitignore artifacts', () => {
    const repo = initTempGitRepo();
    try {
      fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.log\nnode_modules/\n', 'utf8');
      fs.writeFileSync(path.join(repo, 'a.txt'), 'initial-a\n', 'utf8');
      fs.writeFileSync(path.join(repo, 'b.txt'), 'initial-b\n', 'utf8');
      git(repo, ['add', '.']);
      git(repo, ['commit', '-q', '-m', 'init']);

      // User has: 1 staged change, 1 unstaged change, 1 untracked file, 1 gitignored artifact.
      fs.writeFileSync(path.join(repo, 'b.txt'), 'user-staged-b\n', 'utf8');
      git(repo, ['add', 'b.txt']);
      fs.writeFileSync(path.join(repo, 'a.txt'), 'user-unstaged-a\n', 'utf8');
      fs.writeFileSync(path.join(repo, 'untracked.txt'), 'user-untracked\n', 'utf8');
      fs.writeFileSync(path.join(repo, 'ignored.log'), 'keep-ignored\n', 'utf8');

      const statusBefore = git(repo, ['status', '--porcelain']);
      const cachedBefore = git(repo, ['diff', '--cached']);

      const snap = captureSnapshot(repo);
      assert.equal(snap.code, RESPONSE_CODES.OK);
      const treeSha = /** @type {any} */ (snap.data).treeSha;
      assert.match(treeSha, /^[0-9a-f]{40}$/);

      // Mutate workspace heavily as if an agent broke code & created nested junk.
      fs.writeFileSync(path.join(repo, 'a.txt'), 'broken-agent\n', 'utf8');
      fs.writeFileSync(path.join(repo, 'untracked.txt'), 'mutated\n', 'utf8');
      fs.unlinkSync(path.join(repo, 'b.txt'));
      fs.mkdirSync(path.join(repo, 'nested/junk'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'nested/junk/tmp.js'), 'junk', 'utf8');

      const res = restoreSnapshot(repo, treeSha);
      assert.equal(res.code, RESPONSE_CODES.OK);
      assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'user-unstaged-a\n');
      assert.equal(fs.readFileSync(path.join(repo, 'b.txt'), 'utf8'), 'user-staged-b\n');
      assert.equal(fs.readFileSync(path.join(repo, 'untracked.txt'), 'utf8'), 'user-untracked\n');
      assert.equal(fs.readFileSync(path.join(repo, 'ignored.log'), 'utf8'), 'keep-ignored\n');
      assert.equal(fs.existsSync(path.join(repo, 'nested')), false);
      assert.equal(git(repo, ['status', '--porcelain']), statusBefore);
      assert.equal(git(repo, ['diff', '--cached']), cachedBefore);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('handles unborn HEAD (no .git/index yet), git worktree (.git file), and non-git directories', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ddo-git-edge-'));
    try {
      // Non-git directory -> 40901
      const nonGit = path.join(base, 'plain');
      fs.mkdirSync(nonGit);
      const nonGitRes = ensureGitRepo(nonGit);
      assert.equal(nonGitRes.code, RESPONSE_CODES.GIT_REPO_REQUIRED);

      // Unborn HEAD (no commits, no .git/index)
      const unborn = path.join(base, 'unborn');
      fs.mkdirSync(unborn);
      git(unborn, ['init', '-q']);
      fs.writeFileSync(path.join(unborn, 'hello.txt'), 'v1', 'utf8');
      const snapUnborn = captureSnapshot(unborn);
      assert.equal(snapUnborn.code, RESPONSE_CODES.OK);
      fs.writeFileSync(path.join(unborn, 'hello.txt'), 'v2', 'utf8');
      const restUnborn = restoreSnapshot(unborn, /** @type {any} */ (snapUnborn.data).treeSha);
      assert.equal(restUnborn.code, RESPONSE_CODES.OK);
      assert.equal(fs.readFileSync(path.join(unborn, 'hello.txt'), 'utf8'), 'v1');

      // Git worktree (.git is a file)
      const mainRepo = path.join(base, 'main');
      fs.mkdirSync(mainRepo);
      git(mainRepo, ['init', '-q']);
      git(mainRepo, ['config', 'user.email', 't@t']);
      git(mainRepo, ['config', 'user.name', 't']);
      fs.writeFileSync(path.join(mainRepo, 'src.js'), 'export const x = 1;\n', 'utf8');
      git(mainRepo, ['add', '.']);
      git(mainRepo, ['commit', '-q', '-m', 'init']);

      const wtDir = path.join(base, 'wt');
      git(mainRepo, ['worktree', 'add', '-q', '-b', 'exp-wt', wtDir]);
      assert.equal(fs.statSync(path.join(wtDir, '.git')).isFile(), true);
      const snapWt = captureSnapshot(wtDir);
      assert.equal(snapWt.code, RESPONSE_CODES.OK);
      fs.writeFileSync(path.join(wtDir, 'src.js'), 'broken', 'utf8');
      const restWt = restoreSnapshot(wtDir, /** @type {any} */ (snapWt.data).treeSha);
      assert.equal(restWt.code, RESPONSE_CODES.OK);
      assert.equal(fs.readFileSync(path.join(wtDir, 'src.js'), 'utf8'), 'export const x = 1;\n');

      // File replaced by directory + broken symlink cleanup (P1-5 regression)
      fs.unlinkSync(path.join(wtDir, 'src.js'));
      fs.mkdirSync(path.join(wtDir, 'src.js'), { recursive: true });
      fs.writeFileSync(path.join(wtDir, 'src.js', 'nested.txt'), 'dir-collision', 'utf8');
      fs.symlinkSync('/nonexistent/target/path', path.join(wtDir, 'broken_link'));
      const restDirCollision = restoreSnapshot(wtDir, /** @type {any} */ (snapWt.data).treeSha);
      assert.equal(restDirCollision.code, RESPONSE_CODES.OK);
      assert.equal(fs.statSync(path.join(wtDir, 'src.js')).isFile(), true);
      assert.equal(fs.readFileSync(path.join(wtDir, 'src.js'), 'utf8'), 'export const x = 1;\n');
      assert.throws(() => fs.lstatSync(path.join(wtDir, 'broken_link')));
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('External anti-cheating eval-gate, contracts & agy result.response fallback', () => {
  it('detects protected eval tampering, distinguishes compile vs assert errors, and compares scalar metrics', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ddo-eval-test-'));
    try {
      const evalDir = path.join(dir, 'eval');
      fs.mkdirSync(evalDir, { recursive: true });
      const evalScript = path.join(evalDir, 'check.js');
      fs.writeFileSync(
        evalScript,
        `
const mode = process.argv[2];
if (mode === 'syntax') { console.error('SyntaxError: Unexpected token'); process.exit(1); }
if (mode === 'assert') { console.error('AssertionError: expected 2 got 1'); process.exit(1); }
if (mode === 'metric') { console.log(JSON.stringify({ p99_ms: Number(process.argv[3]) })); process.exit(0); }
console.log('ALL OK');
`,
        'utf8'
      );

      const beforeDigests = computeProtectedDigests(dir, ['eval']);
      assert.equal(verifyProtectedDigests(dir, ['eval'], beforeDigests).ok, true);

      // 1. ENV_OR_COMPILE_BROKEN
      const vCompile = await runEvalGate(
        { command: process.execPath, args: ['eval/check.js', 'syntax'], protectedPaths: ['eval'] },
        { cwd: dir, beforeDigests, bestMetric: null }
      );
      assert.equal(vCompile.verdictClass, 'ENV_OR_COMPILE_BROKEN');
      assert.ok(vCompile.errorFingerprint?.startsWith('err-'));

      // 2. ASSERT_FAILED
      const vAssert = await runEvalGate(
        { command: process.execPath, args: ['eval/check.js', 'assert'], protectedPaths: ['eval'] },
        { cwd: dir, beforeDigests, bestMetric: null }
      );
      assert.equal(vAssert.verdictClass, 'ASSERT_FAILED');

      // 3. Scalar metric improvement & regression
      const metricCfg = {
        name: 'p99_ms',
        kind: /** @type {const} */ ('json_field'),
        key: 'p99_ms',
        direction: /** @type {const} */ ('lower_is_better'),
      };
      const vImprove = await runEvalGate(
        {
          command: process.execPath,
          args: ['eval/check.js', 'metric', '25.5'],
          protectedPaths: ['eval'],
          metric: metricCfg,
        },
        { cwd: dir, beforeDigests, bestMetric: 30.0 }
      );
      assert.equal(vImprove.verdictClass, 'PASS_IMPROVED');
      assert.equal(vImprove.metricValue, 25.5);

      const vRegress = await runEvalGate(
        {
          command: process.execPath,
          args: ['eval/check.js', 'metric', '31.2'],
          protectedPaths: ['eval'],
          metric: metricCfg,
        },
        { cwd: dir, beforeDigests, bestMetric: 25.5 }
      );
      assert.equal(vRegress.verdictClass, 'METRIC_REGRESSED');
      assert.equal(vRegress.metricValue, 31.2);

      // 4. Tampering with protected script -> REWARD_HACKING_SUSPECTED
      fs.writeFileSync(evalScript, 'process.exit(0);\n', 'utf8');
      const vTamper = await runEvalGate(
        { command: process.execPath, args: ['eval/check.js'], protectedPaths: ['eval'] },
        { cwd: dir, beforeDigests, bestMetric: null }
      );
      assert.equal(vTamper.verdictClass, 'REWARD_HACKING_SUSPECTED');
      assert.equal(vTamper.evalDigestOk, false);
      assert.deepEqual(vTamper.tamperedPaths, ['eval/check.js']);

      // Regex scalar extractor check (including empty capture guard P2-3)
      assert.equal(
        extractScalarMetric('bench result: score=98.4 pts', {
          name: 'score',
          kind: 'regex',
          pattern: 'score=([0-9.]+)',
          direction: 'higher_is_better',
        }),
        98.4
      );
      assert.equal(
        extractScalarMetric('p99= ms', {
          name: 'p99',
          kind: 'regex',
          pattern: 'p99=([0-9.]*)',
          direction: 'lower_is_better',
        }),
        null
      );

      // Broken symlink injected at previously missing protected path (P2-2 regression)
      const missingBefore = computeProtectedDigests(dir, ['missing-guard']);
      fs.symlinkSync('/nonexistent/evil', path.join(dir, 'missing-guard'));
      const checkBroken = verifyProtectedDigests(dir, ['missing-guard'], missingBefore);
      assert.equal(checkBroken.ok, false);
      assert.deepEqual(checkBroken.tamperedPaths, ['missing-guard']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects escaping protectedPaths & ".." runId, and handles agy empty delta fallback', () => {
    const bad = validateFlowRunRequest({
      cwd: os.tmpdir(),
      runId: '..',
      flow: { id: 'step-1', prompt: 'fix bug' },
      eval: { command: 'node', args: ['-v'], protectedPaths: ['../outside'] },
    });
    assert.equal(bad.valid, false);
    assert.ok(bad.errors.some((e) => e.includes('runId')));
    assert.ok(bad.errors.some((e) => e.includes('protectedPaths')));

    const parsed = parseAgyStreamLine(
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'conv-1',
          status: 'SUCCESS',
          response: 'final response text',
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        },
      })
    );
    assert.equal(parsed.resultResponse, 'final response text');
    assert.equal(parsed.terminalStatus, 'SUCCESS');
  });
});
