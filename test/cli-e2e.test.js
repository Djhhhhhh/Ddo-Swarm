import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { RESPONSE_CODES } from '../src/contracts/schemas.js';

const BIN_PATH = path.resolve(process.cwd(), 'bin/ddo-swarm.js');

/**
 * Run bin/ddo-swarm.js with isolated DDO_SWARM_HOME and return { status, stdout, stderr, json }.
 * @param {string[]} args
 * @param {string} swarmHome
 */
function runCli(args, swarmHome) {
  try {
    const stdout = execFileSync(process.execPath, [BIN_PATH, ...args], {
      env: { ...process.env, DDO_SWARM_HOME: swarmHome },
      encoding: 'utf8',
    });
    return { status: 0, stdout, stderr: '', json: JSON.parse(stdout) };
  } catch (err) {
    const e = /** @type {any} */ (err);
    const stdout = String(e.stdout ?? '');
    const stderr = String(e.stderr ?? '');
    let json = null;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = null;
    }
    return { status: e.status ?? 1, stdout, stderr, json };
  }
}

describe('CLI end-to-end (isolated DDO_SWARM_HOME)', () => {
  let tmpHome = '';

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ddo-swarm-e2e-'));
  });

  afterEach(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('manages user-level config lifecycle and guards activeProfile', () => {
    const initRes = runCli(['config', 'init', '--json'], tmpHome);
    assert.equal(initRes.status, 0);
    assert.equal(initRes.json.code, RESPONSE_CODES.OK);
    assert.equal(initRes.json.data.configPath, path.join(tmpHome, 'config.json'));

    const useRes = runCli(['config', 'use', 'stub', '--json'], tmpHome);
    assert.equal(useRes.status, 0);
    assert.equal(useRes.json.data.activeProfile, 'stub');

    const setRes = runCli(
      [
        'config',
        'set',
        'agy-review',
        '--kind',
        'agy-cli',
        '--model',
        'gemini-4-carbon-high',
        '--effort',
        'high',
        '--mode',
        'plan',
        '--sandbox',
        '--json',
      ],
      tmpHome
    );
    assert.equal(setRes.status, 0);
    const reviewProfile = setRes.json.data.profiles.find((p) => p.name === 'agy-review');
    assert.equal(reviewProfile.options.sandbox, true);
    assert.equal(reviewProfile.options.mode, 'plan');

    const rmActive = runCli(['config', 'remove', 'stub', '--json'], tmpHome);
    assert.equal(rmActive.status, 1);
    assert.equal(rmActive.json.code, RESPONSE_CODES.INVALID_CONFIG);

    const rmOk = runCli(['config', 'remove', 'agy-review', '--json'], tmpHome);
    assert.equal(rmOk.status, 0);
  });

  it('runs --prompt, --prompt-file, and --input with monotonic JSONL seq under one runId', () => {
    assert.equal(runCli(['config', 'init', '--json'], tmpHome).status, 0);
    assert.equal(runCli(['config', 'use', 'stub', '--json'], tmpHome).status, 0);

    const promptFile = path.join(tmpHome, 'prompt.md');
    fs.writeFileSync(promptFile, 'long task from file', 'utf8');

    const taskFile = path.join(tmpHome, 'task.json');
    fs.writeFileSync(
      taskFile,
      JSON.stringify({
        runId: 'batch-1',
        callId: 'call-from-json',
        parentCallId: 'call-1',
        model: 'custom-model',
        input: {
          prompt: 'structured task',
          systemPrompt: 'sys rule',
          contextFiles: [promptFile],
          outputSchema: { type: 'object' },
        },
        metadata: { role: 'reviewer' },
      }),
      'utf8'
    );

    const r1 = runCli(['run', '--prompt', 'hello', '--run-id', 'batch-1', '--call-id', 'call-1', '--json'], tmpHome);
    assert.equal(r1.status, 0);
    assert.equal(r1.json.code, RESPONSE_CODES.OK);
    assert.equal(r1.json.data.callId, 'call-1');

    const r2 = runCli(['run', '--prompt-file', promptFile, '--run-id', 'batch-1', '--call-id', 'call-2', '--json'], tmpHome);
    assert.equal(r2.status, 0);
    assert.equal(r2.json.data.outputText, 'stub: long task from file');

    const r3 = runCli(['run', '--input', taskFile, '--json'], tmpHome);
    assert.equal(r3.status, 0);
    assert.equal(r3.json.data.runId, 'batch-1');
    assert.equal(r3.json.data.callId, 'call-from-json');
    assert.equal(r3.json.data.parentCallId, 'call-1');
    assert.equal(r3.json.data.model, 'custom-model');
    assert.deepEqual(r3.json.data.metadata, { role: 'reviewer' });

    const logLines = fs
      .readFileSync(r1.json.data.logPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(logLines.length, 9); // 3 calls * (call_start + driver_event + call_end)
    assert.deepEqual(
      logLines.map((l) => l.seq),
      [1, 2, 3, 4, 5, 6, 7, 8, 9]
    );
    assert.deepEqual(
      logLines.filter((l) => l.event === 'call_end').map((l) => l.callId),
      ['call-1', 'call-2', 'call-from-json']
    );
  });

  it('returns exact exit codes and 5-digit codes on usage/missing errors', () => {
    const noInput = runCli(['run', '--json'], tmpHome);
    assert.equal(noInput.status, 2);
    assert.equal(noInput.json.code, RESPONSE_CODES.CLI_USAGE_ERROR);

    const dupInput = runCli(['run', '--prompt', 'a', '--prompt-file', 'b', '--json'], tmpHome);
    assert.equal(dupInput.status, 2);
    assert.equal(dupInput.json.code, RESPONSE_CODES.CLI_USAGE_ERROR);

    const missingFile = runCli(['run', '--input', path.join(tmpHome, 'missing.json'), '--json'], tmpHome);
    assert.equal(missingFile.status, 1);
    assert.equal(missingFile.json.code, RESPONSE_CODES.FILE_NOT_FOUND);

    const missingProfile = runCli(['run', '--prompt', 'a', '--profile', 'ghost', '--json'], tmpHome);
    assert.equal(missingProfile.status, 1);
    assert.equal(missingProfile.json.code, RESPONSE_CODES.PROFILE_OR_DRIVER_NOT_FOUND);
  });
});
