import fs from 'node:fs';
import path from 'node:path';
import { validateLogRecord } from '../contracts/validate.js';

/**
 * Count non-empty lines in an existing JSONL file so `seq` stays monotonic across calls.
 * @param {string} filePath
 * @returns {number}
 */
function readLastSeq(filePath) {
  if (!fs.existsSync(filePath)) return 0;
  const content = fs.readFileSync(filePath, 'utf8');
  if (!content) return 0;
  const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return 0;
  try {
    const last = JSON.parse(lines[lines.length - 1]);
    if (typeof last?.seq === 'number' && Number.isInteger(last.seq) && last.seq > 0) {
      return last.seq;
    }
  } catch {
    // Fallback to line count when trailing line is unparseable.
  }
  return lines.length;
}

/**
 * Create an append-only JSONL event log writer scoped to `<logDir>/<runId>/events.jsonl`.
 * Multiple callIds may interleave safely inside the same runId log file.
 *
 * @param {string} logDir
 * @param {string} runId
 */
export function createEventLog(logDir, runId) {
  const runDir = path.join(logDir, runId);
  const logPath = path.join(runDir, 'events.jsonl');
  fs.mkdirSync(runDir, { recursive: true });
  let seq = readLastSeq(logPath);

  /**
   * Append a single validated LogRecord line.
   * @param {'call_start' | 'driver_event' | 'call_end' | 'flow_start' | 'span_snapshot' | 'span_eval' | 'span_decision' | 'flow_end'} event
   * @param {string} callId
   * @param {Record<string, unknown>} payload
   * @returns {import('../contracts/schemas.js').LogRecord}
   */
  function append(event, callId, payload) {
    seq += 1;
    /** @type {import('../contracts/schemas.js').LogRecord} */
    const record = {
      seq,
      ts: new Date().toISOString(),
      runId,
      callId,
      event,
      payload,
    };
    const check = validateLogRecord(record);
    if (!check.valid) {
      throw new Error(`Invalid LogRecord: ${check.errors.join('; ')}`);
    }
    fs.appendFileSync(logPath, JSON.stringify(record) + '\n', 'utf8');
    return record;
  }

  return { runDir, logPath, append };
}
