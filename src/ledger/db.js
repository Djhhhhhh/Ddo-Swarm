import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RESPONSE_CODES, createEnvelope } from '../contracts/schemas.js';
import { resolveSwarmHome } from '../config/store.js';

/**
 * Resolve default user-level SQLite ledger path (`<swarmHome>/ledger.db`).
 * @param {string | null} [overridePath]
 * @returns {string}
 */
export function resolveLedgerPath(overridePath = null) {
  if (overridePath && overridePath.trim().length > 0) {
    return path.resolve(overridePath.trim());
  }
  return path.join(resolveSwarmHome(), 'ledger.db');
}

/**
 * Safely parse a nullable JSON text column without throwing on corrupt/missing legacy data.
 * @param {unknown} raw
 * @returns {any}
 */
function safeJsonParse(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Idempotently add new nullable columns to existing SQLite tables without touching legacy data.
 * @param {DatabaseSync} db
 * @param {string} tableName
 * @param {Array<[string, string]>} columns
 */
function ensureSchemaColumns(db, tableName, columns) {
  const existing = new Set(
    /** @type {Array<{ name: string }>} */ (db.prepare(`PRAGMA table_info(${tableName})`).all()).map(
      (c) => c.name
    )
  );
  for (const [colName, colType] of columns) {
    if (!existing.has(colName)) {
      db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${colType};`);
    }
  }
}

/**
 * Map a raw SQLite `operator_spans` row to camelCase OperatorSpan + computed metricDelta.
 * @param {Record<string, any>} row
 * @param {number | null} [metricDelta]
 */
function mapSpanRow(row, metricDelta = null) {
  return {
    spanId: row.span_id,
    runId: row.run_id,
    parentSpanId: row.parent_span_id,
    stepIndex: row.step_index,
    flowId: row.flow_id,
    callId: row.call_id,
    profileName: row.profile_name,
    model: row.model,
    agentId: row.agent_id ?? null,
    agentRole: row.agent_role ?? null,
    agentName: row.agent_name ?? null,
    assignedBy: row.assigned_by ?? null,
    preTreeSha: row.pre_tree_sha,
    postTreeSha: row.post_tree_sha,
    branchOutcome: row.branch_outcome,
    verdictClass: row.verdict_class,
    metricValue: row.metric_value,
    metricDelta,
    errorFingerprint: row.error_fingerprint,
    durationMs: row.duration_ms,
    totalTokens: row.total_tokens,
    summary: row.summary,
    evalResults: safeJsonParse(row.eval_results_json),
    createdAt: row.created_at,
  };
}

/**
 * Compute dynamic per-run aggregates and per-span metricDelta purely from rows (zero stored redundancy).
 * @param {Record<string, any>} runRow
 * @param {Record<string, any>[]} spanRows
 */
function hydrateRunAndSpans(runRow, spanRows) {
  let keptCount = 0;
  let resetCount = 0;
  /** @type {number | null} */
  let bestMetric = null;

  const spans = spanRows.map((row) => {
    if (row.branch_outcome === 'keep') keptCount += 1;
    if (row.branch_outcome === 'reset') resetCount += 1;

    let delta = null;
    if (typeof row.metric_value === 'number' && Number.isFinite(row.metric_value)) {
      if (bestMetric !== null) {
        delta = Number((row.metric_value - bestMetric).toFixed(4));
      }
      if (row.branch_outcome === 'keep') {
        bestMetric = row.metric_value;
      }
    }

    return mapSpanRow(row, delta);
  });

  const totalSteps = spanRows.length;
  const wasteRatio =
    totalSteps === 0 ? 0 : Number(((totalSteps - keptCount) / totalSteps).toFixed(4));

  const run = {
    runId: runRow.run_id,
    cwd: runRow.cwd,
    strategyMode: runRow.strategy_mode,
    status: runRow.status,
    stopReason: runRow.stop_reason,
    initialTreeSha: runRow.initial_tree_sha,
    bestTreeSha: runRow.best_tree_sha,
    metricName: runRow.metric_name,
    metricDirection: runRow.metric_direction,
    logPath: runRow.log_path,
    goal: runRow.goal ?? null,
    leadAgentId: runRow.lead_agent_id ?? null,
    evalDimensions: safeJsonParse(runRow.eval_dimensions_json),
    roster: safeJsonParse(runRow.roster_json),
    startedAt: runRow.started_at,
    finishedAt: runRow.finished_at,
    // Dynamically aggregated (never stored redundantly in `runs`):
    totalSteps,
    keptCount,
    resetCount,
    bestMetric,
    wasteRatio,
  };

  return { run, spans };
}

/**
 * Open (and lazily initialize unless `readOnly: true`) the zero-dependency built-in `node:sqlite` WAL ledger.
 * Strict PRAGMA ordering: journal_mode=WAL -> busy_timeout=5000 -> synchronous=NORMAL -> foreign_keys=ON.
 *
 * @param {string | null} [ledgerPathOverride]
 * @param {{ readOnly?: boolean }} [opts]
 */
export function openLedger(ledgerPathOverride = null, opts = {}) {
  const ledgerPath = resolveLedgerPath(ledgerPathOverride);
  const readOnly = Boolean(opts.readOnly);
  if (!readOnly) {
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  }

  const db = new DatabaseSync(ledgerPath, { readOnly });
  try {
    if (!readOnly) {
      db.exec('PRAGMA journal_mode = WAL;');
      db.exec('PRAGMA busy_timeout = 5000;');
      db.exec('PRAGMA synchronous = NORMAL;');
      db.exec('PRAGMA foreign_keys = ON;');

      // Compact 2-table schema with idempotent nullable column evolution (zero redundant derived columns).
      db.exec(`
        CREATE TABLE IF NOT EXISTS runs (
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
          goal TEXT,
          lead_agent_id TEXT,
          eval_dimensions_json TEXT,
          roster_json TEXT,
          started_at TEXT NOT NULL,
          finished_at TEXT
        );

        CREATE TABLE IF NOT EXISTS operator_spans (
          span_id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES runs(run_id),
          parent_span_id TEXT,
          step_index INTEGER NOT NULL,
          flow_id TEXT NOT NULL,
          call_id TEXT NOT NULL,
          profile_name TEXT NOT NULL,
          model TEXT,
          agent_id TEXT,
          agent_role TEXT,
          agent_name TEXT,
          assigned_by TEXT,
          pre_tree_sha TEXT,
          post_tree_sha TEXT,
          branch_outcome TEXT NOT NULL,
          verdict_class TEXT NOT NULL,
          metric_value REAL,
          error_fingerprint TEXT,
          duration_ms INTEGER NOT NULL,
          total_tokens INTEGER,
          summary TEXT,
          eval_results_json TEXT,
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_spans_run_step
          ON operator_spans(run_id, step_index);
      `);

      ensureSchemaColumns(db, 'runs', [
        ['goal', 'TEXT'],
        ['lead_agent_id', 'TEXT'],
        ['eval_dimensions_json', 'TEXT'],
        ['roster_json', 'TEXT'],
      ]);
      ensureSchemaColumns(db, 'operator_spans', [
        ['agent_id', 'TEXT'],
        ['agent_role', 'TEXT'],
        ['agent_name', 'TEXT'],
        ['assigned_by', 'TEXT'],
        ['eval_results_json', 'TEXT'],
      ]);
    } else {
      db.exec('PRAGMA busy_timeout = 5000;');
    }
  } catch (err) {
    try {
      db.close();
    } catch {
      // Ignore close failure on init error.
    }
    throw err;
  }

  const insertRunStmt = readOnly
    ? null
    : db.prepare(`
        INSERT INTO runs (
          run_id, cwd, strategy_mode, status, stop_reason,
          initial_tree_sha, best_tree_sha, metric_name, metric_direction,
          log_path, goal, lead_agent_id, eval_dimensions_json, roster_json,
          started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

  const reopenRunStmt = readOnly
    ? null
    : db.prepare(`
        UPDATE runs
        SET status = 'running',
            stop_reason = NULL,
            strategy_mode = ?,
            best_tree_sha = ?,
            metric_name = COALESCE(metric_name, ?),
            metric_direction = COALESCE(metric_direction, ?),
            goal = COALESCE(goal, ?),
            lead_agent_id = COALESCE(lead_agent_id, ?),
            eval_dimensions_json = COALESCE(eval_dimensions_json, ?),
            roster_json = COALESCE(?, roster_json),
            finished_at = NULL
        WHERE run_id = ?
      `);

  const finishRunStmt = readOnly
    ? null
    : db.prepare(`
        UPDATE runs
        SET status = ?,
            stop_reason = ?,
            best_tree_sha = ?,
            roster_json = COALESCE(?, roster_json),
            finished_at = ?
        WHERE run_id = ?
      `);

  const insertSpanStmt = readOnly
    ? null
    : db.prepare(`
        INSERT INTO operator_spans (
          span_id, run_id, parent_span_id, step_index, flow_id, call_id,
          profile_name, model, agent_id, agent_role, agent_name, assigned_by,
          pre_tree_sha, post_tree_sha,
          branch_outcome, verdict_class, metric_value, error_fingerprint,
          duration_ms, total_tokens, summary, eval_results_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

  const getRunStmt = db.prepare('SELECT * FROM runs WHERE run_id = ?');
  const listRunsStmt = db.prepare('SELECT * FROM runs ORDER BY started_at DESC LIMIT ?');
  const listSpansStmt = db.prepare(
    'SELECT * FROM operator_spans WHERE run_id = ? ORDER BY step_index ASC'
  );
  const getSpanStmt = db.prepare('SELECT * FROM operator_spans WHERE span_id = ?');

  /**
   * @param {{
   *   runId: string,
   *   cwd: string,
   *   strategyMode: string,
   *   initialTreeSha: string | null,
   *   metricName: string | null,
   *   metricDirection: string | null,
   *   logPath: string | null,
   *   startedAt?: string,
   * }} entry
   */
  function recordRunStart(entry) {
    insertRunStmt.run(
      entry.runId,
      entry.cwd,
      entry.strategyMode,
      'running',
      null,
      entry.initialTreeSha ?? null,
      entry.initialTreeSha ?? null,
      entry.metricName ?? null,
      entry.metricDirection ?? null,
      entry.logPath ?? null,
      entry.goal ?? null,
      entry.leadAgentId ?? null,
      Array.isArray(entry.evalDimensions) ? JSON.stringify(entry.evalDimensions) : null,
      Array.isArray(entry.roster) ? JSON.stringify(entry.roster) : null,
      entry.startedAt ?? new Date().toISOString(),
      null
    );
  }

  /**
   * Reopen an existing run in place so resumed steps append under the same runId.
   * Backfills metric_name/metric_direction/eval_dimensions/roster when absent.
   * @param {{
   *   runId: string,
   *   strategyMode: string,
   *   bestTreeSha: string | null,
   *   metricName?: string | null,
   *   metricDirection?: string | null,
   *   goal?: string | null,
   *   leadAgentId?: string | null,
   *   evalDimensions?: import('../contracts/schemas.js').EvalDimensionConfig[] | null,
   *   roster?: import('../contracts/schemas.js').AgentIdentity[] | null,
   * }} entry
   */
  function recordRunResume(entry) {
    reopenRunStmt.run(
      entry.strategyMode,
      entry.bestTreeSha ?? null,
      entry.metricName ?? null,
      entry.metricDirection ?? null,
      entry.goal ?? null,
      entry.leadAgentId ?? null,
      Array.isArray(entry.evalDimensions) ? JSON.stringify(entry.evalDimensions) : null,
      Array.isArray(entry.roster) ? JSON.stringify(entry.roster) : null,
      entry.runId
    );
  }

  /**
   * @param {{
   *   runId: string,
   *   status: string,
   *   stopReason: string | null,
   *   bestTreeSha: string | null,
   *   finishedAt?: string,
   * }} entry
   */
  function recordRunFinish(entry) {
    finishRunStmt.run(
      entry.status,
      entry.stopReason ?? null,
      entry.bestTreeSha ?? null,
      Array.isArray(entry.roster) ? JSON.stringify(entry.roster) : null,
      entry.finishedAt ?? new Date().toISOString(),
      entry.runId
    );
  }

  /**
   * @param {import('../contracts/schemas.js').OperatorSpan} span
   */
  function recordSpan(span) {
    insertSpanStmt.run(
      span.spanId,
      span.runId,
      span.parentSpanId ?? null,
      span.stepIndex,
      span.flowId,
      span.callId,
      span.profileName,
      span.model ?? null,
      span.agentId ?? null,
      span.agentRole ?? null,
      span.agentName ?? null,
      span.assignedBy ?? null,
      span.preTreeSha ?? null,
      span.postTreeSha ?? null,
      span.branchOutcome,
      span.verdictClass,
      span.metricValue ?? null,
      span.errorFingerprint ?? null,
      span.durationMs,
      span.totalTokens ?? null,
      span.summary ?? null,
      Array.isArray(span.evalResults) ? JSON.stringify(span.evalResults) : null,
      span.createdAt
    );
  }

  /**
   * Fetch a single run with dynamically hydrated aggregates and ordered spans.
   * @param {string} runId
   */
  function getRunWithSpans(runId) {
    const runRow = /** @type {Record<string, any> | undefined} */ (getRunStmt.get(runId));
    if (!runRow) return null;
    const spanRows = /** @type {Record<string, any>[]} */ (listSpansStmt.all(runId));
    return hydrateRunAndSpans(runRow, spanRows);
  }

  /**
   * Fetch a single span by spanId (with dynamically computed metricDelta).
   * @param {string} spanId
   */
  function getSpanById(spanId) {
    const row = /** @type {Record<string, any> | undefined} */ (getSpanStmt.get(spanId));
    if (!row) return null;
    const bundle = getRunWithSpans(row.run_id);
    if (!bundle) return mapSpanRow(row, null);
    return bundle.spans.find((s) => s.spanId === spanId) ?? mapSpanRow(row, null);
  }

  /**
   * List recent runs with dynamically computed aggregates.
   * @param {number} [limit]
   */
  function listRecentRuns(limit = 10) {
    const rows = /** @type {Record<string, any>[]} */ (listRunsStmt.all(limit));
    return rows.map((runRow) => {
      const spanRows = /** @type {Record<string, any>[]} */ (listSpansStmt.all(runRow.run_id));
      return hydrateRunAndSpans(runRow, spanRows).run;
    });
  }

  function close() {
    db.close();
  }

  return {
    ledgerPath,
    recordRunStart,
    recordRunResume,
    recordRunFinish,
    recordSpan,
    getRunWithSpans,
    getSpanById,
    listRecentRuns,
    close,
  };
}

/**
 * Convenience read-only inspect helper returning a standard 5-digit ResponseEnvelope.
 * @param {string | null} targetId
 * @param {{ ledgerPath?: string | null, limit?: number }} [opts]
 * @returns {import('../contracts/schemas.js').ResponseEnvelope}
 */
export function inspectLedger(targetId = null, opts = {}) {
  const ledgerPath = resolveLedgerPath(opts.ledgerPath ?? null);
  if (!fs.existsSync(ledgerPath)) {
    return createEnvelope(RESPONSE_CODES.FILE_NOT_FOUND, `ledger database not found: ${ledgerPath}`, {
      targetId,
      ledgerPath,
    });
  }

  let ledger = null;
  try {
    ledger = openLedger(ledgerPath, { readOnly: true });
    if (!targetId) {
      const runs = ledger.listRecentRuns(opts.limit ?? 10);
      return createEnvelope(RESPONSE_CODES.OK, 'ok', {
        kind: 'list',
        ledgerPath,
        runs,
      });
    }

    const runBundle = ledger.getRunWithSpans(targetId);
    if (runBundle) {
      return createEnvelope(RESPONSE_CODES.OK, 'ok', {
        kind: 'run',
        ledgerPath,
        run: runBundle.run,
        spans: runBundle.spans,
      });
    }

    const span = ledger.getSpanById(targetId);
    if (span) {
      return createEnvelope(RESPONSE_CODES.OK, 'ok', {
        kind: 'span',
        ledgerPath,
        span,
      });
    }

    return createEnvelope(RESPONSE_CODES.FILE_NOT_FOUND, `run or span not found: ${targetId}`, {
      targetId,
      ledgerPath,
    });
  } catch (err) {
    return createEnvelope(RESPONSE_CODES.LEDGER_ERROR, 'failed to inspect ledger', {
      targetId,
      ledgerPath,
      reason: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (ledger) {
      try {
        ledger.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}
