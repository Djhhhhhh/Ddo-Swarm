import { spawn } from 'node:child_process';

const SIGKILL_GRACE_MS = 2000;
const MAX_STDERR_SUMMARY_LEN = 2000;

/**
 * Truncate stderr text for diagnostics summary.
 * @param {string} text
 * @returns {string | null}
 */
export function summarizeStderr(text) {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.length <= MAX_STDERR_SUMMARY_LEN) return trimmed;
  return `${trimmed.slice(0, MAX_STDERR_SUMMARY_LEN)}... [truncated]`;
}

/**
 * Spawn an external CLI command safely (`shell: false`), streaming stdout/stderr line-by-line
 * with timeout kill escalation and AbortSignal support.
 *
 * @param {{
 *   command: string,
 *   args: string[],
 *   cwd: string,
 *   timeoutMs: number,
 *   signal?: AbortSignal | null,
 *   stdinText?: string | null,
 *   onStdoutLine?: (line: string) => void,
 *   onStderrLine?: (line: string) => void,
 * }} opts
 * @returns {Promise<{
 *   outcome: 'exit' | 'binary_missing' | 'timeout' | 'aborted' | 'spawn_error',
 *   exitCode: number | null,
 *   durationMs: number,
 *   stderrSummary: string | null,
 *   errorMessage: string | null,
 * }>}
 */
export function runProcess(opts) {
  const startMs = Date.now();
  const {
    command,
    args,
    cwd,
    timeoutMs,
    signal = null,
    stdinText = null,
    onStdoutLine,
    onStderrLine,
  } = opts;

  if (signal?.aborted) {
    return Promise.resolve({
      outcome: 'aborted',
      exitCode: null,
      durationMs: Date.now() - startMs,
      stderrSummary: null,
      errorMessage: 'invocation aborted before process spawn',
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let stdoutBuf = '';
    let stderrBuf = '';
    let stderrAll = '';
    /** @type {NodeJS.Timeout | null} */
    let timeoutTimer = null;
    /** @type {NodeJS.Timeout | null} */
    let killTimer = null;

    /** @type {import('node:child_process').ChildProcess | null} */
    let child = null;

    const cleanup = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    /**
     * @param {{
     *   outcome: 'exit' | 'binary_missing' | 'timeout' | 'aborted' | 'spawn_error',
     *   exitCode: number | null,
     *   errorMessage: string | null,
     * }} res
     */
    const finish = (res) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        ...res,
        durationMs: Date.now() - startMs,
        stderrSummary: summarizeStderr(stderrAll),
      });
    };

    const terminateChild = () => {
      if (!child || child.killed) return;
      try {
        child.kill('SIGTERM');
      } catch {
        return;
      }
      killTimer = setTimeout(() => {
        try {
          if (child && child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
          }
        } catch {
          // Process already exited.
        }
      }, SIGKILL_GRACE_MS);
      if (typeof killTimer.unref === 'function') killTimer.unref();
    };

    const onAbort = () => {
      if (settled) return;
      aborted = true;
      terminateChild();
    };

    try {
      child = spawn(command, args, {
        cwd,
        env: process.env,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
      finish({
        outcome: code === 'ENOENT' ? 'binary_missing' : 'spawn_error',
        exitCode: null,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      terminateChild();
    }, timeoutMs);
    if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref();

    /**
     * @param {string} chunk
     * @param {boolean} isStderr
     */
    const pushChunk = (chunk, isStderr) => {
      if (isStderr) {
        stderrAll += chunk;
        stderrBuf += chunk;
        const lines = stderrBuf.split(/\r?\n/);
        stderrBuf = lines.pop() ?? '';
        for (const line of lines) {
          if (line.length > 0 && onStderrLine) onStderrLine(line);
        }
      } else {
        stdoutBuf += chunk;
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? '';
        for (const line of lines) {
          if (line.length > 0 && onStdoutLine) onStdoutLine(line);
        }
      }
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => pushChunk(String(chunk), false));
    child.stderr?.on('data', (chunk) => pushChunk(String(chunk), true));

    if (child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE when child exits before consuming stdin.
      });
      if (stdinText !== null) {
        child.stdin.end(stdinText, 'utf8');
      } else {
        child.stdin.end();
      }
    }

    child.on('error', (err) => {
      const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
      finish({
        outcome: code === 'ENOENT' ? 'binary_missing' : 'spawn_error',
        exitCode: null,
        errorMessage:
          code === 'ENOENT'
            ? `command not found: ${command}`
            : (err instanceof Error ? err.message : String(err)),
      });
    });

    child.on('close', (exitCode) => {
      if (stdoutBuf.length > 0 && onStdoutLine) onStdoutLine(stdoutBuf);
      if (stderrBuf.length > 0 && onStderrLine) onStderrLine(stderrBuf);
      stdoutBuf = '';
      stderrBuf = '';

      if (aborted) {
        finish({
          outcome: 'aborted',
          exitCode: null,
          errorMessage: 'invocation aborted by caller',
        });
      } else if (timedOut) {
        finish({
          outcome: 'timeout',
          exitCode: null,
          errorMessage: `command timed out after ${timeoutMs}ms`,
        });
      } else {
        finish({
          outcome: 'exit',
          exitCode: typeof exitCode === 'number' ? exitCode : null,
          errorMessage: exitCode === 0 ? null : `process exited with code ${exitCode}`,
        });
      }
    });
  });
}
