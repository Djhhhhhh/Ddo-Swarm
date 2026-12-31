import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { RESPONSE_CODES, createEnvelope } from '../contracts/schemas.js';

const TREE_SHA_RE = /^[0-9a-f]{40}$/;

/**
 * Execute a git plumbing/porcelain command safely without shell interpolation.
 * @param {string} cwd
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
function runGit(cwd, args, env = process.env) {
  return execFileSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
  });
}

/**
 * Create a unique temporary index path in os.tmpdir().
 * @returns {string}
 */
function makeTempIndexPath() {
  return path.join(
    os.tmpdir(),
    `ddo-swarm-idx-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
  );
}

/**
 * Safely remove a temporary file if it exists.
 * @param {string} filePath
 */
function safeUnlink(filePath) {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // Ignore best-effort cleanup error.
  }
}

/**
 * Remove empty ancestor directories up to (but never including) repoRoot.
 * @param {string} repoRoot
 * @param {string} filePath
 */
function pruneEmptyParentDirs(repoRoot, filePath) {
  const rootResolved = path.resolve(repoRoot);
  let dir = path.dirname(path.resolve(filePath));
  while (dir !== rootResolved && dir.startsWith(rootResolved + path.sep)) {
    try {
      const entries = fs.readdirSync(dir);
      if (entries.length > 0) break;
      fs.rmdirSync(dir);
      dir = path.dirname(dir);
    } catch {
      break;
    }
  }
}

/**
 * Verify that `cwd` is inside a Git working tree and resolve its real root and index path.
 * Supports normal repositories, unborn HEAD (no index file yet), and git worktrees (.git is a file).
 *
 * @param {string} cwd
 * @returns {import('../contracts/schemas.js').ResponseEnvelope}
 */
export function ensureGitRepo(cwd) {
  const absCwd = path.resolve(cwd);
  if (!fs.existsSync(absCwd)) {
    return createEnvelope(RESPONSE_CODES.GIT_REPO_REQUIRED, `directory does not exist: ${absCwd}`, {
      cwd: absCwd,
    });
  }
  try {
    const repoRoot = runGit(absCwd, ['rev-parse', '--show-toplevel']).trim();
    const rawIdxPath = runGit(repoRoot, ['rev-parse', '--git-path', 'index']).trim();
    const realIndexPath = path.resolve(repoRoot, rawIdxPath);
    return createEnvelope(RESPONSE_CODES.OK, 'ok', {
      repoRoot,
      realIndexPath,
    });
  } catch (err) {
    return createEnvelope(
      RESPONSE_CODES.GIT_REPO_REQUIRED,
      `not a git repository: ${absCwd}`,
      {
        cwd: absCwd,
        reason: err instanceof Error ? err.message : String(err),
      }
    );
  }
}

/**
 * Capture a lossless working-tree snapshot (tracked edits + untracked files, respecting .gitignore)
 * via Seeded GIT_INDEX_FILE without touching the real .git/index or HEAD.
 *
 * Note: Git tree objects do not track empty directories.
 *
 * @param {string} cwd
 * @returns {import('../contracts/schemas.js').ResponseEnvelope}
 */
export function captureSnapshot(cwd) {
  const checked = ensureGitRepo(cwd);
  if (checked.code !== RESPONSE_CODES.OK || !checked.data) return checked;

  const { repoRoot, realIndexPath } = /** @type {{ repoRoot: string, realIndexPath: string }} */ (
    checked.data
  );
  const tmpIdx = makeTempIndexPath();
  const startMs = performance.now();

  try {
    if (fs.existsSync(realIndexPath)) {
      fs.copyFileSync(realIndexPath, tmpIdx);
    }
    const env = { ...process.env, GIT_INDEX_FILE: tmpIdx };
    runGit(repoRoot, ['add', '-A'], env);
    const treeSha = runGit(repoRoot, ['write-tree'], env).trim();
    if (!TREE_SHA_RE.test(treeSha)) {
      return createEnvelope(RESPONSE_CODES.SNAPSHOT_ERROR, 'git write-tree returned invalid sha', {
        repoRoot,
        treeSha,
      });
    }
    return createEnvelope(RESPONSE_CODES.OK, 'ok', {
      treeSha,
      repoRoot,
      durationMs: Math.round(performance.now() - startMs),
    });
  } catch (err) {
    return createEnvelope(RESPONSE_CODES.SNAPSHOT_ERROR, 'failed to capture git snapshot', {
      repoRoot,
      reason: err instanceof Error ? err.message : String(err),
    });
  } finally {
    safeUnlink(tmpIdx);
  }
}

/**
 * Losslessly restore the working tree to a previously captured `treeSha` without modifying
 * the real .git/index (user's staging area), HEAD, or .gitignore-matched artifacts.
 *
 * @param {string} cwd
 * @param {string} treeSha
 * @returns {import('../contracts/schemas.js').ResponseEnvelope}
 */
export function restoreSnapshot(cwd, treeSha) {
  if (typeof treeSha !== 'string' || !TREE_SHA_RE.test(treeSha)) {
    return createEnvelope(RESPONSE_CODES.SNAPSHOT_ERROR, `invalid snapshot treeSha: ${treeSha}`, {
      treeSha,
    });
  }

  const checked = ensureGitRepo(cwd);
  if (checked.code !== RESPONSE_CODES.OK || !checked.data) return checked;

  const { repoRoot } = /** @type {{ repoRoot: string }} */ (checked.data);
  const tmpIdx = makeTempIndexPath();
  const startMs = performance.now();

  try {
    const env = { ...process.env, GIT_INDEX_FILE: tmpIdx };
    runGit(repoRoot, ['read-tree', treeSha], env);

    // Every non-ignored file that existed at snapshot time is in tmpIdx (loaded from treeSha).
    // Delete post-snapshot files (including broken symlinks and directories replacing snapshot files)
    // BEFORE checkout-index so directory-vs-file replacements never block restoration.
    const extrasRaw = runGit(repoRoot, ['ls-files', '-z', '--others', '--exclude-standard'], env);
    const extraFiles = extrasRaw.split('\0').filter((p) => p.length > 0);
    let removedCount = 0;
    for (const rel of extraFiles) {
      const abs = path.resolve(repoRoot, rel);
      if (abs !== repoRoot && abs.startsWith(repoRoot + path.sep)) {
        let existsAsEntry = false;
        try {
          fs.lstatSync(abs);
          existsAsEntry = true;
        } catch {
          existsAsEntry = false;
        }
        if (existsAsEntry) {
          fs.rmSync(abs, { recursive: true, force: true });
          pruneEmptyParentDirs(repoRoot, abs);
          removedCount += 1;
        }
      }
    }

    runGit(repoRoot, ['checkout-index', '-a', '-f'], env);

    return createEnvelope(RESPONSE_CODES.OK, 'ok', {
      treeSha,
      repoRoot,
      removedCount,
      durationMs: Math.round(performance.now() - startMs),
    });
  } catch (err) {
    return createEnvelope(RESPONSE_CODES.SNAPSHOT_ERROR, 'failed to restore git snapshot', {
      repoRoot,
      treeSha,
      reason: err instanceof Error ? err.message : String(err),
    });
  } finally {
    safeUnlink(tmpIdx);
  }
}
