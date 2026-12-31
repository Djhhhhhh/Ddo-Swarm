import {
  DEFAULT_MAX_CONSECUTIVE_SAME_ERROR,
  DEFAULT_MAX_NO_CHANGE_STEPS,
} from '../contracts/schemas.js';

/**
 * Pure deterministic (0 LLM) trajectory pathology analyzer & watchdog.
 * Detects:
 * 1. Repeated identical error fingerprints (`repeated_error`)
 * 2. Consecutive no-change idling steps (`no_change_loop`)
 * 3. Tree hash ping-pong cycles returning to a previously rejected `postTreeSha` (`tree_cycle`)
 *
 * @param {import('../contracts/schemas.js').OperatorSpan[]} spans
 * @param {{
 *   maxConsecutiveSameError?: number,
 *   maxNoChangeSteps?: number,
 *   windowStartIndex?: number,
 * }} [strategy]
 * @returns {{
 *   shouldStop: boolean,
 *   stopReason: 'repeated_error' | 'no_change_loop' | 'tree_cycle' | null,
 *   pathologyFlags: string[],
 *   wasteRatio: number,
 * }}
 */
export function analyzePathology(spans, strategy = {}) {
  const maxSameErr = strategy.maxConsecutiveSameError ?? DEFAULT_MAX_CONSECUTIVE_SAME_ERROR;
  const maxNoChange = strategy.maxNoChangeSteps ?? DEFAULT_MAX_NO_CHANGE_STEPS;
  const windowStart =
    typeof strategy.windowStartIndex === 'number' &&
    Number.isInteger(strategy.windowStartIndex) &&
    strategy.windowStartIndex > 0
      ? Math.min(strategy.windowStartIndex, spans.length)
      : 0;

  const total = spans.length;
  if (total === 0) {
    return {
      shouldStop: false,
      stopReason: null,
      pathologyFlags: [],
      wasteRatio: 0,
    };
  }

  const keptCount = spans.filter((s) => s.branchOutcome === 'keep').length;
  const wasteRatio = Number(((total - keptCount) / total).toFixed(4));
  /** @type {string[]} */
  const pathologyFlags = [];

  if (total <= windowStart) {
    return {
      shouldStop: false,
      stopReason: null,
      pathologyFlags,
      wasteRatio,
    };
  }

  const latest = spans[total - 1];
  const latestPassed =
    latest.verdictClass === 'PASS' || latest.verdictClass === 'PASS_IMPROVED';

  // 1. Consecutive identical error fingerprint at tail (within active recovery/resume window).
  if (!latestPassed && latest.errorFingerprint) {
    let streak = 0;
    for (let i = total - 1; i >= windowStart; i -= 1) {
      if (spans[i].errorFingerprint === latest.errorFingerprint) {
        streak += 1;
      } else {
        break;
      }
    }
    if (streak >= maxSameErr) {
      pathologyFlags.push(`repeated_error:${latest.errorFingerprint}x${streak}`);
      return {
        shouldStop: true,
        stopReason: 'repeated_error',
        pathologyFlags,
        wasteRatio,
      };
    }
  }

  // 2. Consecutive no-change steps (preTreeSha === postTreeSha) without passing (within active window).
  if (
    !latestPassed &&
    latest.preTreeSha !== null &&
    latest.postTreeSha !== null &&
    latest.preTreeSha === latest.postTreeSha
  ) {
    let noChangeStreak = 0;
    for (let i = total - 1; i >= windowStart; i -= 1) {
      const s = spans[i];
      const passed = s.verdictClass === 'PASS' || s.verdictClass === 'PASS_IMPROVED';
      if (
        !passed &&
        s.preTreeSha !== null &&
        s.postTreeSha !== null &&
        s.preTreeSha === s.postTreeSha
      ) {
        noChangeStreak += 1;
      } else {
        break;
      }
    }
    if (noChangeStreak >= maxNoChange) {
      pathologyFlags.push(`no_change_loop:x${noChangeStreak}`);
      return {
        shouldStop: true,
        stopReason: 'no_change_loop',
        pathologyFlags,
        wasteRatio,
      };
    }
  }

  // 3. Ping-pong tree cycle: latest rejected postTreeSha (with actual changes) matches an earlier rejected postTreeSha.
  if (
    !latestPassed &&
    latest.postTreeSha !== null &&
    latest.preTreeSha !== null &&
    latest.postTreeSha !== latest.preTreeSha
  ) {
    const seenEarlier = spans
      .slice(0, total - 1)
      .some(
        (s) =>
          s.branchOutcome !== 'keep' &&
          s.postTreeSha !== null &&
          s.preTreeSha !== null &&
          s.postTreeSha !== s.preTreeSha &&
          s.postTreeSha === latest.postTreeSha
      );
    if (seenEarlier) {
      pathologyFlags.push(`tree_cycle:${latest.postTreeSha.slice(0, 8)}`);
      return {
        shouldStop: true,
        stopReason: 'tree_cycle',
        pathologyFlags,
        wasteRatio,
      };
    }
  }

  return {
    shouldStop: false,
    stopReason: null,
    pathologyFlags,
    wasteRatio,
  };
}
