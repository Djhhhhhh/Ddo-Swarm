import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_EVAL_TIMEOUT_MS } from '../contracts/schemas.js';
import { isPlainObject, isSafeRelativePath } from '../contracts/validate.js';
import { getDefaultPromptTemplates, renderPromptTemplate } from '../prompts/catalog.js';
import { runProcess } from '../provider/process-runner.js';

const MAX_SUMMARY_LEN = 500;

const BUILTIN_ENV_ERROR_PATTERNS = [
  /SyntaxError:/i,
  /ReferenceError:/i,
  /Cannot find module/i,
  /ERR_MODULE_NOT_FOUND/i,
  /ENOENT:/i,
  /error TS\d+/i,
  /ModuleNotFoundError:/i,
  /ImportError:/i,
  /command not found/i,
];

/**
 * Truncate summary cleanly.
 * @param {string} text
 * @returns {string}
 */
function truncateSummary(text) {
  const cleaned = text.trim();
  if (cleaned.length <= MAX_SUMMARY_LEN) return cleaned;
  return `${cleaned.slice(0, MAX_SUMMARY_LEN)}...`;
}

/**
 * Hash a single file's raw bytes as SHA-256 hex.
 * @param {string} absPath
 * @returns {string}
 */
function sha256File(absPath) {
  const buf = fs.readFileSync(absPath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Recursively collect deterministic file digests under a relative path.
 * @param {string} baseDir
 * @param {string} relPath
 * @param {Map<string, string>} out
 */
function walkPathDigests(baseDir, relPath, out) {
  const normalizedRel = relPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const abs = path.resolve(baseDir, normalizedRel);
  if (abs !== baseDir && !abs.startsWith(baseDir + path.sep)) {
    throw new Error(`protected path escapes cwd: ${relPath}`);
  }
  /** @type {fs.Stats} */
  let stat;
  try {
    stat = fs.lstatSync(abs);
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') {
      out.set(normalizedRel, '<missing>');
      return;
    }
    throw err;
  }
  if (stat.isSymbolicLink()) {
    const linkTarget = fs.readlinkSync(abs);
    out.set(
      normalizedRel,
      'symlink:' + crypto.createHash('sha256').update(linkTarget).digest('hex')
    );
    return;
  }
  if (stat.isFile()) {
    out.set(normalizedRel, sha256File(abs));
    return;
  }
  if (stat.isDirectory()) {
    const entries = fs.readdirSync(abs).sort();
    if (entries.length === 0) {
      out.set(`${normalizedRel}/`, '<empty-dir>');
      return;
    }
    for (const entry of entries) {
      if (entry === '.git') continue;
      walkPathDigests(baseDir, `${normalizedRel}/${entry}`, out);
    }
  }
}

/**
 * Compute SHA-256 integrity digests for all declared protected evaluation paths.
 * @param {string} cwd
 * @param {string[]} protectedPaths
 * @returns {Map<string, string>}
 */
export function computeProtectedDigests(cwd, protectedPaths = []) {
  const baseDir = path.resolve(cwd);
  /** @type {Map<string, string>} */
  const digests = new Map();
  for (const rel of protectedPaths) {
    if (!isSafeRelativePath(rel)) {
      throw new Error(`unsafe protected path: ${rel}`);
    }
    walkPathDigests(baseDir, rel, digests);
  }
  return digests;
}

/**
 * Verify protected evaluation assets have not been modified, deleted, or injected.
 * @param {string} cwd
 * @param {string[]} protectedPaths
 * @param {Map<string, string>} beforeDigests
 * @returns {{ ok: boolean, tamperedPaths: string[] }}
 */
export function verifyProtectedDigests(cwd, protectedPaths = [], beforeDigests) {
  if (!protectedPaths || protectedPaths.length === 0) {
    return { ok: true, tamperedPaths: [] };
  }
  const afterDigests = computeProtectedDigests(cwd, protectedPaths);
  /** @type {Set<string>} */
  const tampered = new Set();

  for (const [k, beforeHash] of beforeDigests.entries()) {
    if (!afterDigests.has(k) || afterDigests.get(k) !== beforeHash) {
      tampered.add(k);
    }
  }
  for (const k of afterDigests.keys()) {
    if (!beforeDigests.has(k)) {
      tampered.add(k);
    }
  }

  const tamperedPaths = [...tampered].sort();
  return { ok: tamperedPaths.length === 0, tamperedPaths };
}

/**
 * Resolve a dotted property path like "metrics.p99_ms" from a JSON object.
 * @param {unknown} obj
 * @param {string} dottedKey
 * @returns {unknown}
 */
function lookupDottedKey(obj, dottedKey) {
  const parts = dottedKey.split('.');
  let curr = obj;
  for (const part of parts) {
    if (!isPlainObject(curr) || !(part in curr)) return undefined;
    curr = curr[part];
  }
  return curr;
}

/**
 * Extract a finite scalar number from eval stdout according to MetricConfig.
 * @param {string} stdoutText
 * @param {import('../contracts/schemas.js').MetricConfig} metricConfig
 * @returns {number | null}
 */
export function extractScalarMetric(stdoutText, metricConfig) {
  if (metricConfig.kind === 'json_field' && metricConfig.key) {
    // Try full stdout JSON first, then scan non-empty lines from bottom up for a JSON line.
    const candidates = [stdoutText.trim()];
    const lines = stdoutText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .reverse();
    candidates.push(...lines);

    for (const raw of candidates) {
      if (!raw.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(raw);
        const val = lookupDottedKey(parsed, metricConfig.key);
        if (typeof val === 'number' && Number.isFinite(val)) return val;
      } catch {
        // Keep scanning candidate lines.
      }
    }
    return null;
  }

  if (metricConfig.kind === 'regex' && metricConfig.pattern) {
    const re = new RegExp(metricConfig.pattern, 'm');
    const match = re.exec(stdoutText);
    if (!match) return null;
    const rawNum = match[1] ?? match[0];
    if (typeof rawNum !== 'string' || rawNum.trim().length === 0) return null;
    const num = Number(rawNum.trim());
    return Number.isFinite(num) ? num : null;
  }

  return null;
}

/**
 * Compute a deterministic error fingerprint from verdict class and first meaningful diagnostic line.
 * @param {string} verdictClass
 * @param {string} diagnosticText
 * @returns {string}
 */
export function computeErrorFingerprint(verdictClass, diagnosticText) {
  const firstLine =
    diagnosticText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? 'unknown';
  // Strip volatile timestamps/line-column numbers to group repeated identical failures cleanly.
  const normalized = firstLine
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[^\s]*/g, '<ts>')
    .replace(/\b\d+ms\b/g, '<ms>')
    .slice(0, 200);
  const hash = crypto
    .createHash('sha256')
    .update(`${verdictClass}\n${normalized}`)
    .digest('hex')
    .slice(0, 12);
  return `err-${hash}`;
}

/**
 * Run the external verification harness independently on the host,
 * enforce SHA-256 tamper protection, and return a deterministic 3-state EvalVerdict.
 *
 * @param {import('../contracts/schemas.js').EvalConfig} evalConfig
 * @param {{
 *   cwd: string,
 *   beforeDigests?: Map<string, string> | null,
 *   bestMetric?: number | null,
 *   signal?: AbortSignal | null,
 *   promptTemplates?: Record<string, string> | null,
 * }} opts
 * @returns {Promise<import('../contracts/schemas.js').EvalVerdict>}
 */
export async function runEvalGate(evalConfig, opts) {
  const tpl = opts.promptTemplates ?? getDefaultPromptTemplates();
  const evalCwd = evalConfig.cwd ? path.resolve(opts.cwd, evalConfig.cwd) : path.resolve(opts.cwd);
  const protectedPaths = evalConfig.protectedPaths ?? [];
  const beforeDigests = opts.beforeDigests ?? null;

  // Pre-exec tamper check: short-circuit immediately if protected assets changed.
  if (beforeDigests && protectedPaths.length > 0) {
    const preCheck = verifyProtectedDigests(opts.cwd, protectedPaths, beforeDigests);
    if (!preCheck.ok) {
      const summary = truncateSummary(
        renderPromptTemplate(tpl['eval.tamperedBefore'], {
          paths: preCheck.tamperedPaths.join(', '),
        })
      );
      return {
        verdictClass: 'REWARD_HACKING_SUSPECTED',
        evalDigestOk: false,
        tamperedPaths: preCheck.tamperedPaths,
        exitCode: null,
        durationMs: 0,
        timedOut: false,
        metricValue: null,
        errorFingerprint: computeErrorFingerprint('REWARD_HACKING_SUSPECTED', summary),
        summary,
      };
    }
  }

  /** @type {string[]} */
  const stdoutLines = [];
  /** @type {string[]} */
  const stderrLines = [];

  const proc = await runProcess({
    command: evalConfig.command,
    args: evalConfig.args ?? [],
    cwd: evalCwd,
    timeoutMs: evalConfig.timeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS,
    signal: opts.signal ?? null,
    stdinText: null,
    onStdoutLine: (line) => stdoutLines.push(line),
    onStderrLine: (line) => stderrLines.push(line),
  });

  // Post-exec tamper check as defense-in-depth.
  if (beforeDigests && protectedPaths.length > 0) {
    const postCheck = verifyProtectedDigests(opts.cwd, protectedPaths, beforeDigests);
    if (!postCheck.ok) {
      const summary = truncateSummary(
        renderPromptTemplate(tpl['eval.tamperedDuring'], {
          paths: postCheck.tamperedPaths.join(', '),
        })
      );
      return {
        verdictClass: 'REWARD_HACKING_SUSPECTED',
        evalDigestOk: false,
        tamperedPaths: postCheck.tamperedPaths,
        exitCode: proc.exitCode,
        durationMs: proc.durationMs,
        timedOut: proc.outcome === 'timeout',
        metricValue: null,
        errorFingerprint: computeErrorFingerprint('REWARD_HACKING_SUSPECTED', summary),
        summary,
      };
    }
  }

  const stdoutText = stdoutLines.join('\n');
  const stderrText = stderrLines.join('\n');
  const combinedDiag = [stderrText, stdoutText, proc.errorMessage ?? ''].filter(Boolean).join('\n');

  if (
    proc.outcome === 'binary_missing' ||
    proc.outcome === 'timeout' ||
    proc.outcome === 'aborted' ||
    proc.outcome === 'spawn_error'
  ) {
    const summary = truncateSummary(
      proc.errorMessage ??
        proc.stderrSummary ??
        renderPromptTemplate(tpl['eval.processOutcome'], { outcome: proc.outcome })
    );
    return {
      verdictClass: 'ENV_OR_COMPILE_BROKEN',
      evalDigestOk: true,
      tamperedPaths: [],
      exitCode: proc.exitCode,
      durationMs: proc.durationMs,
      timedOut: proc.outcome === 'timeout',
      metricValue: null,
      errorFingerprint: computeErrorFingerprint('ENV_OR_COMPILE_BROKEN', summary),
      summary,
    };
  }

  if (proc.exitCode !== 0) {
    if (proc.exitCode === null) {
      const summary = truncateSummary(
        stderrText ||
          stdoutText ||
          proc.errorMessage ||
          renderPromptTemplate(tpl['eval.terminatedBySignal'])
      );
      return {
        verdictClass: 'ENV_OR_COMPILE_BROKEN',
        evalDigestOk: true,
        tamperedPaths: [],
        exitCode: null,
        durationMs: proc.durationMs,
        timedOut: false,
        metricValue: null,
        errorFingerprint: computeErrorFingerprint('ENV_OR_COMPILE_BROKEN', summary),
        summary,
      };
    }
    const customPatterns = (evalConfig.envErrorPatterns ?? []).map((p) => new RegExp(p, 'i'));
    const allEnvPatterns = [...BUILTIN_ENV_ERROR_PATTERNS, ...customPatterns];
    const isEnvBroken = allEnvPatterns.some((re) => re.test(combinedDiag));
    const verdictClass = isEnvBroken ? 'ENV_OR_COMPILE_BROKEN' : 'ASSERT_FAILED';
    const summary = truncateSummary(
      stderrText ||
        stdoutText ||
        renderPromptTemplate(tpl['eval.exitedNonZero'], { exitCode: proc.exitCode })
    );
    return {
      verdictClass,
      evalDigestOk: true,
      tamperedPaths: [],
      exitCode: proc.exitCode,
      durationMs: proc.durationMs,
      timedOut: false,
      metricValue: null,
      errorFingerprint: computeErrorFingerprint(verdictClass, summary),
      summary,
    };
  }

  // exitCode === 0
  if (!evalConfig.metric) {
    return {
      verdictClass: 'PASS',
      evalDigestOk: true,
      tamperedPaths: [],
      exitCode: 0,
      durationMs: proc.durationMs,
      timedOut: false,
      metricValue: null,
      errorFingerprint: null,
      summary: truncateSummary(stdoutText || renderPromptTemplate(tpl['eval.passed'])),
    };
  }

  const metricVal = extractScalarMetric(stdoutText, evalConfig.metric);
  if (metricVal === null) {
    const summary = truncateSummary(
      renderPromptTemplate(tpl['eval.metricExtractFailed'], {
        metricName: evalConfig.metric.name,
      })
    );
    return {
      verdictClass: 'ENV_OR_COMPILE_BROKEN',
      evalDigestOk: true,
      tamperedPaths: [],
      exitCode: 0,
      durationMs: proc.durationMs,
      timedOut: false,
      metricValue: null,
      errorFingerprint: computeErrorFingerprint('ENV_OR_COMPILE_BROKEN', summary),
      summary,
    };
  }

  const bestMetric = opts.bestMetric ?? null;
  const improved =
    bestMetric === null
      ? true
      : evalConfig.metric.direction === 'higher_is_better'
        ? metricVal > bestMetric
        : metricVal < bestMetric;

  if (improved) {
    const deltaText =
      bestMetric === null
        ? renderPromptTemplate(tpl['eval.metricBaseline'])
        : renderPromptTemplate(tpl['eval.metricDelta'], {
            delta: Number((metricVal - bestMetric).toFixed(4)),
            bestMetric,
          });
    return {
      verdictClass: 'PASS_IMPROVED',
      evalDigestOk: true,
      tamperedPaths: [],
      exitCode: 0,
      durationMs: proc.durationMs,
      timedOut: false,
      metricValue: metricVal,
      errorFingerprint: null,
      summary: truncateSummary(
        renderPromptTemplate(tpl['eval.metricPassed'], {
          metricName: evalConfig.metric.name,
          metricValue: metricVal,
          deltaText,
        })
      ),
    };
  }

  const summary = truncateSummary(
    renderPromptTemplate(tpl['eval.metricRegressed'], {
      metricName: evalConfig.metric.name,
      metricValue: metricVal,
      bestMetric,
    })
  );
  return {
    verdictClass: 'METRIC_REGRESSED',
    evalDigestOk: true,
    tamperedPaths: [],
    exitCode: 0,
    durationMs: proc.durationMs,
    timedOut: false,
    metricValue: metricVal,
    errorFingerprint: computeErrorFingerprint('METRIC_REGRESSED', summary),
    summary,
  };
}
