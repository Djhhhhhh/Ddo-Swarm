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
 * Resolve the primary scalar MetricConfig for a run (legacy eval.metric or first/primary hard_metric dimension).
 * @param {import('../contracts/schemas.js').EvalConfig | null | undefined} evalConfig
 * @returns {{ dimId: string | null, metric: import('../contracts/schemas.js').MetricConfig } | null}
 */
export function resolvePrimaryMetricConfig(evalConfig) {
  if (!evalConfig) return null;
  if (evalConfig.metric) {
    return { dimId: null, metric: evalConfig.metric };
  }
  if (Array.isArray(evalConfig.dimensions)) {
    const metricDims = evalConfig.dimensions.filter(
      (d) => (d.kind === 'hard_metric' || d.kind === 'hard_check') && d.metric
    );
    if (metricDims.length === 0) return null;
    const primary = metricDims.find((d) => d.metric?.primary === true) ?? metricDims[0];
    return primary?.metric ? { dimId: primary.id, metric: primary.metric } : null;
  }
  return null;
}

/**
 * Evaluate a single host hard probe (either legacy top-level eval or one hard_check/hard_metric dimension).
 * @param {{
 *   command: string,
 *   args?: string[],
 *   cwd?: string | null,
 *   timeoutMs?: number | null,
 *   envErrorPatterns?: string[],
 *   metric?: import('../contracts/schemas.js').MetricConfig | null,
 * }} probe
 * @param {{
 *   baseCwd: string,
 *   bestMetric: number | null,
 *   signal?: AbortSignal | null,
 *   tpl: Record<string, string>,
 * }} ctx
 */
async function executeHostProbe(probe, ctx) {
  const evalCwd = probe.cwd ? path.resolve(ctx.baseCwd, probe.cwd) : path.resolve(ctx.baseCwd);
  /** @type {string[]} */
  const stdoutLines = [];
  /** @type {string[]} */
  const stderrLines = [];

  const proc = await runProcess({
    command: probe.command,
    args: probe.args ?? [],
    cwd: evalCwd,
    timeoutMs: probe.timeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS,
    signal: ctx.signal ?? null,
    stdinText: null,
    onStdoutLine: (line) => stdoutLines.push(line),
    onStderrLine: (line) => stderrLines.push(line),
  });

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
        renderPromptTemplate(ctx.tpl['eval.processOutcome'], { outcome: proc.outcome })
    );
    return {
      verdictClass: /** @type {'ENV_OR_COMPILE_BROKEN'} */ ('ENV_OR_COMPILE_BROKEN'),
      exitCode: proc.exitCode,
      durationMs: proc.durationMs,
      timedOut: proc.outcome === 'timeout',
      metricValue: null,
      metricDelta: null,
      summary,
    };
  }

  if (proc.exitCode !== 0) {
    if (proc.exitCode === null) {
      const summary = truncateSummary(
        stderrText ||
          stdoutText ||
          proc.errorMessage ||
          renderPromptTemplate(ctx.tpl['eval.terminatedBySignal'])
      );
      return {
        verdictClass: /** @type {'ENV_OR_COMPILE_BROKEN'} */ ('ENV_OR_COMPILE_BROKEN'),
        exitCode: null,
        durationMs: proc.durationMs,
        timedOut: false,
        metricValue: null,
        metricDelta: null,
        summary,
      };
    }
    const customPatterns = (probe.envErrorPatterns ?? []).map((p) => new RegExp(p, 'i'));
    const allEnvPatterns = [...BUILTIN_ENV_ERROR_PATTERNS, ...customPatterns];
    const isEnvBroken = allEnvPatterns.some((re) => re.test(combinedDiag));
    const verdictClass = /** @type {'ENV_OR_COMPILE_BROKEN' | 'ASSERT_FAILED'} */ (
      isEnvBroken ? 'ENV_OR_COMPILE_BROKEN' : 'ASSERT_FAILED'
    );
    const summary = truncateSummary(
      stderrText ||
        stdoutText ||
        renderPromptTemplate(ctx.tpl['eval.exitedNonZero'], { exitCode: proc.exitCode })
    );
    return {
      verdictClass,
      exitCode: proc.exitCode,
      durationMs: proc.durationMs,
      timedOut: false,
      metricValue: null,
      metricDelta: null,
      summary,
    };
  }

  // exitCode === 0
  if (!probe.metric) {
    return {
      verdictClass: /** @type {'PASS'} */ ('PASS'),
      exitCode: 0,
      durationMs: proc.durationMs,
      timedOut: false,
      metricValue: null,
      metricDelta: null,
      summary: truncateSummary(stdoutText || renderPromptTemplate(ctx.tpl['eval.passed'])),
    };
  }

  const metricVal = extractScalarMetric(stdoutText, probe.metric);
  if (metricVal === null) {
    const summary = truncateSummary(
      renderPromptTemplate(ctx.tpl['eval.metricExtractFailed'], {
        metricName: probe.metric.name,
      })
    );
    return {
      verdictClass: /** @type {'ENV_OR_COMPILE_BROKEN'} */ ('ENV_OR_COMPILE_BROKEN'),
      exitCode: 0,
      durationMs: proc.durationMs,
      timedOut: false,
      metricValue: null,
      metricDelta: null,
      summary,
    };
  }

  const bestMetric = ctx.bestMetric ?? null;
  const metricDelta = bestMetric === null ? null : Number((metricVal - bestMetric).toFixed(4));
  const improved =
    bestMetric === null
      ? true
      : probe.metric.direction === 'higher_is_better'
        ? metricVal > bestMetric
        : metricVal < bestMetric;

  if (improved) {
    const deltaText =
      bestMetric === null
        ? renderPromptTemplate(ctx.tpl['eval.metricBaseline'])
        : renderPromptTemplate(ctx.tpl['eval.metricDelta'], {
            delta: metricDelta,
            bestMetric,
          });
    return {
      verdictClass: /** @type {'PASS_IMPROVED'} */ ('PASS_IMPROVED'),
      exitCode: 0,
      durationMs: proc.durationMs,
      timedOut: false,
      metricValue: metricVal,
      metricDelta,
      summary: truncateSummary(
        renderPromptTemplate(ctx.tpl['eval.metricPassed'], {
          metricName: probe.metric.name,
          metricValue: metricVal,
          deltaText,
        })
      ),
    };
  }

  const summary = truncateSummary(
    renderPromptTemplate(ctx.tpl['eval.metricRegressed'], {
      metricName: probe.metric.name,
      metricValue: metricVal,
      bestMetric,
    })
  );
  return {
    verdictClass: /** @type {'METRIC_REGRESSED'} */ ('METRIC_REGRESSED'),
    exitCode: 0,
    durationMs: proc.durationMs,
    timedOut: false,
    metricValue: metricVal,
    metricDelta,
    summary,
  };
}

const HARD_FAILURE_RANK = Object.freeze({
  ENV_OR_COMPILE_BROKEN: 3,
  ASSERT_FAILED: 2,
  METRIC_REGRESSED: 1,
});

/**
 * Run the external verification harness independently on the host,
 * enforce SHA-256 tamper protection, and return a deterministic EvalVerdict
 * (with per-dimension `dimensionResults` when dynamic `evalConfig.dimensions` is configured).
 *
 * @param {import('../contracts/schemas.js').EvalConfig} evalConfig
 * @param {{
 *   cwd: string,
 *   beforeDigests?: Map<string, string> | null,
 *   bestMetric?: number | null,
 *   bestDimMetrics?: Map<string, number> | null,
 *   signal?: AbortSignal | null,
 *   promptTemplates?: Record<string, string> | null,
 * }} opts
 * @returns {Promise<import('../contracts/schemas.js').EvalVerdict>}
 */
export async function runEvalGate(evalConfig, opts) {
  const tpl = opts.promptTemplates ?? getDefaultPromptTemplates();
  const protectedPaths = evalConfig.protectedPaths ?? [];
  const beforeDigests = opts.beforeDigests ?? null;
  const hasDimensions = Array.isArray(evalConfig.dimensions) && evalConfig.dimensions.length > 0;

  /**
   * Build tampered dimension placeholders when dimensions[] is configured.
   * @param {string} reason
   * @returns {import('../contracts/schemas.js').EvalDimensionResult[] | null}
   */
  const buildTamperedDimResults = (reason) => {
    if (!hasDimensions) return null;
    return /** @type {import('../contracts/schemas.js').EvalDimensionConfig[]} */ (
      evalConfig.dimensions
    ).map((d) => ({
      id: d.id,
      name: d.name,
      kind: d.kind,
      blocking: d.blocking !== undefined ? d.blocking : d.kind !== 'llm_judge',
      status: 'tampered',
      exitCode: null,
      durationMs: 0,
      metricName: d.metric?.name ?? null,
      metricValue: null,
      metricDelta: null,
      summary: reason,
    }));
  };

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
        dimensionResults: buildTamperedDimResults(summary),
      };
    }
  }

  // Legacy single-command path (when dimensions[] is not configured).
  if (!hasDimensions) {
    const probeRes = await executeHostProbe(
      {
        command: /** @type {string} */ (evalConfig.command),
        args: evalConfig.args,
        cwd: evalConfig.cwd,
        timeoutMs: evalConfig.timeoutMs,
        envErrorPatterns: evalConfig.envErrorPatterns,
        metric: evalConfig.metric ?? null,
      },
      {
        baseCwd: opts.cwd,
        bestMetric: opts.bestMetric ?? null,
        signal: opts.signal ?? null,
        tpl,
      }
    );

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
          exitCode: probeRes.exitCode,
          durationMs: probeRes.durationMs,
          timedOut: probeRes.timedOut,
          metricValue: null,
          errorFingerprint: computeErrorFingerprint('REWARD_HACKING_SUSPECTED', summary),
          summary,
          dimensionResults: null,
        };
      }
    }

    const isPass = probeRes.verdictClass === 'PASS' || probeRes.verdictClass === 'PASS_IMPROVED';
    return {
      verdictClass: probeRes.verdictClass,
      evalDigestOk: true,
      tamperedPaths: [],
      exitCode: probeRes.exitCode,
      durationMs: probeRes.durationMs,
      timedOut: probeRes.timedOut,
      metricValue: probeRes.metricValue,
      errorFingerprint: isPass
        ? null
        : computeErrorFingerprint(probeRes.verdictClass, probeRes.summary),
      summary: probeRes.summary,
      dimensionResults: null,
    };
  }

  // Dynamic multi-dimension host hard probes path.
  const dimensions = /** @type {import('../contracts/schemas.js').EvalDimensionConfig[]} */ (
    evalConfig.dimensions
  );
  const primaryMetricInfo = resolvePrimaryMetricConfig(evalConfig);
  const bestDimMetrics = opts.bestDimMetrics ?? new Map();

  /** @type {import('../contracts/schemas.js').EvalDimensionResult[]} */
  const dimensionResults = [];
  let totalDurationMs = 0;
  let anyTimedOut = false;
  /** @type {number | null} */
  let primaryExitCode = 0;
  /** @type {number | null} */
  let primaryMetricValue = null;
  let primaryMetricImproved = false;
  /** @type {'ENV_OR_COMPILE_BROKEN' | 'ASSERT_FAILED' | 'METRIC_REGRESSED' | null} */
  let worstBlockingFailure = null;
  /** @type {string[]} */
  const failureSummaries = [];
  /** @type {string[]} */
  const passSummaries = [];

  for (const dim of dimensions) {
    const blocking = dim.blocking !== undefined ? dim.blocking : dim.kind !== 'llm_judge';
    if (dim.kind === 'llm_judge') {
      // Placeholder: filled by independent reviewer cascade ONLY if all blocking hard gates pass.
      dimensionResults.push({
        id: dim.id,
        name: dim.name,
        kind: 'llm_judge',
        blocking,
        status: 'skipped',
        exitCode: null,
        durationMs: 0,
        metricName: null,
        metricValue: null,
        metricDelta: null,
        summary: '等待宿主机硬门禁结果',
      });
      continue;
    }

    const isPrimaryMetricDim =
      Boolean(primaryMetricInfo) &&
      (primaryMetricInfo?.dimId === dim.id ||
        (primaryMetricInfo?.dimId === null && dim.metric?.name === primaryMetricInfo?.metric.name));
    const priorBest = bestDimMetrics.has(dim.id)
      ? bestDimMetrics.get(dim.id)
      : isPrimaryMetricDim
        ? (opts.bestMetric ?? null)
        : null;

    const probeRes = await executeHostProbe(
      {
        command: /** @type {string} */ (dim.command),
        args: dim.args,
        cwd: dim.cwd ?? evalConfig.cwd ?? null,
        timeoutMs: dim.timeoutMs ?? evalConfig.timeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS,
        envErrorPatterns: [...(evalConfig.envErrorPatterns ?? []), ...(dim.envErrorPatterns ?? [])],
        metric: dim.metric ?? null,
      },
      {
        baseCwd: opts.cwd,
        bestMetric: priorBest ?? null,
        signal: opts.signal ?? null,
        tpl,
      }
    );

    totalDurationMs += probeRes.durationMs;
    if (probeRes.timedOut) anyTimedOut = true;
    if (probeRes.exitCode !== 0 && primaryExitCode === 0) {
      primaryExitCode = probeRes.exitCode;
    }

    const dimPassed =
      probeRes.verdictClass === 'PASS' || probeRes.verdictClass === 'PASS_IMPROVED';

    if (isPrimaryMetricDim && probeRes.metricValue !== null) {
      primaryMetricValue = probeRes.metricValue;
      if (probeRes.verdictClass === 'PASS_IMPROVED') primaryMetricImproved = true;
    }

    /** @type {'pass' | 'fail' | 'warn'} */
    const dimStatus = dimPassed ? 'pass' : blocking ? 'fail' : 'warn';

    dimensionResults.push({
      id: dim.id,
      name: dim.name,
      kind: dim.kind,
      blocking,
      status: dimStatus,
      exitCode: probeRes.exitCode,
      durationMs: probeRes.durationMs,
      metricName: dim.metric?.name ?? null,
      metricValue: probeRes.metricValue,
      metricDelta: probeRes.metricDelta,
      summary: probeRes.summary,
    });

    if (dimPassed) {
      passSummaries.push(`[${dim.name}] ${probeRes.summary}`);
    } else if (blocking) {
      failureSummaries.push(`[${dim.name}] ${probeRes.summary}`);
      const vc = /** @type {'ENV_OR_COMPILE_BROKEN' | 'ASSERT_FAILED' | 'METRIC_REGRESSED'} */ (
        probeRes.verdictClass
      );
      if (
        !worstBlockingFailure ||
        HARD_FAILURE_RANK[vc] > HARD_FAILURE_RANK[worstBlockingFailure]
      ) {
        worstBlockingFailure = vc;
      }
    } else {
      passSummaries.push(`[${dim.name}·警示] ${probeRes.summary}`);
    }
  }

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
        exitCode: primaryExitCode,
        durationMs: totalDurationMs,
        timedOut: anyTimedOut,
        metricValue: null,
        errorFingerprint: computeErrorFingerprint('REWARD_HACKING_SUSPECTED', summary),
        summary,
        dimensionResults: buildTamperedDimResults(summary),
      };
    }
  }

  const hardPassed = worstBlockingFailure === null;
  // Update llm_judge placeholders with clear short-circuit reason if hard gate failed.
  for (const r of dimensionResults) {
    if (r.kind === 'llm_judge') {
      r.summary = hardPassed ? '待独立评审级联复核' : '硬门禁未通过，已短路跳过独立评审';
    }
  }

  if (!hardPassed) {
    const verdictClass = worstBlockingFailure;
    const summary = truncateSummary(failureSummaries.join('；'));
    return {
      verdictClass,
      evalDigestOk: true,
      tamperedPaths: [],
      exitCode: primaryExitCode,
      durationMs: totalDurationMs,
      timedOut: anyTimedOut,
      metricValue: primaryMetricValue,
      errorFingerprint: computeErrorFingerprint(verdictClass, summary),
      summary,
      dimensionResults,
    };
  }

  const verdictClass = primaryMetricImproved ? 'PASS_IMPROVED' : 'PASS';
  const summary = truncateSummary(
    passSummaries.length > 0 ? passSummaries.join('；') : renderPromptTemplate(tpl['eval.passed'])
  );
  return {
    verdictClass,
    evalDigestOk: true,
    tamperedPaths: [],
    exitCode: 0,
    durationMs: totalDurationMs,
    timedOut: anyTimedOut,
    metricValue: primaryMetricValue,
    errorFingerprint: null,
    summary,
    dimensionResults,
  };
}
