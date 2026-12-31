import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { RESPONSE_CODES, createEnvelope } from '../src/contracts/schemas.js';
import {
  validateFlowRunRequest,
  validateInvokeEvent,
  validateInvokeRequest,
  validateInvokeResultData,
  validateLogRecord,
  validateResponseEnvelope,
  validateSwarmConfig,
} from '../src/contracts/validate.js';
import {
  buildDefaultConfig,
  initConfig,
  listProfiles,
  loadConfig,
  removeProfile,
  setProfile,
  useProfile,
} from '../src/config/store.js';

describe('contracts & validation', () => {
  it('validates 5-digit ResponseEnvelope', () => {
    assert.equal(validateResponseEnvelope(createEnvelope(20000, 'ok', { a: 1 })).valid, true);
    assert.equal(validateResponseEnvelope(createEnvelope(40402, 'not found', null)).valid, true);
    assert.equal(validateResponseEnvelope({ code: 200, message: 'ok', data: null }).valid, false);
    assert.equal(validateResponseEnvelope({ code: 20000, message: '', data: null }).valid, false);
    assert.equal(validateResponseEnvelope({ code: 20000, message: 'ok', data: [] }).valid, false);
  });

  it('validates SwarmConfig and agy-cli options', () => {
    const valid = {
      schemaVersion: '1',
      activeProfile: 'agy-helium',
      logDir: '/tmp/ddo-swarm-test-runs',
      defaultTimeoutMs: 60000,
      profiles: {
        'agy-helium': {
          kind: 'agy-cli',
          command: null,
          model: 'gemini-helium-high',
          timeoutMs: null,
          enabled: true,
          options: {
            effort: 'high',
            mode: 'accept-edits',
            sandbox: false,
            disableSlashCommands: false,
            noServer: false,
            extraArgs: [],
          },
        },
        stub: {
          kind: 'stub',
          command: null,
          model: null,
          timeoutMs: null,
          enabled: true,
          options: {},
        },
      },
    };
    assert.equal(validateSwarmConfig(valid).valid, true);

    const badOption = structuredClone(valid);
    badOption.profiles['agy-helium'].options.proxyUrl = 'http://127.0.0.1:8080';
    assert.equal(validateSwarmConfig(badOption).valid, false);

    const badEffort = structuredClone(valid);
    badEffort.profiles['agy-helium'].options.effort = 'ultra';
    assert.equal(validateSwarmConfig(badEffort).valid, false);

    const missingActive = structuredClone(valid);
    missingActive.activeProfile = 'nope';
    assert.equal(validateSwarmConfig(missingActive).valid, false);

    const disabledActive = structuredClone(valid);
    disabledActive.profiles['agy-helium'].enabled = false;
    assert.equal(validateSwarmConfig(disabledActive).valid, false);

    // Custom driver kind works via knownKinds without modifying schemas
    const custom = structuredClone(valid);
    custom.profiles.future = {
      kind: 'future-api',
      command: null,
      model: 'm1',
      timeoutMs: null,
      enabled: true,
      options: { envKey: 'FUTURE_API_KEY' },
    };
    assert.equal(validateSwarmConfig(custom).valid, false);
    assert.equal(validateSwarmConfig(custom, { knownKinds: ['agy-cli', 'stub', 'future-api'] }).valid, true);
  });

  it('validates InvokeRequest, InvokeEvent, InvokeResultData, and LogRecord', () => {
    const req = {
      runId: 'run-1',
      callId: 'call-1',
      parentCallId: null,
      attempt: 1,
      profileName: 'agy-neon',
      model: 'gemini-4-neon-high',
      sessionId: null,
      cwd: '/tmp',
      timeoutMs: 30000,
      input: {
        prompt: 'hello',
        systemPrompt: 'be concise',
        contextFiles: ['README.md'],
        outputSchema: { type: 'object' },
      },
      metadata: { agent: 'planner', step: 1, dryRun: false, note: null },
      signal: null,
    };
    assert.equal(validateInvokeRequest(req).valid, true);
    assert.equal(validateInvokeRequest({ ...req, cwd: 'relative/path' }).valid, false);
    assert.equal(validateInvokeRequest({ ...req, callId: '' }).valid, false);

    const ev = {
      runId: 'run-1',
      callId: 'call-1',
      eventSeq: 1,
      type: 'text',
      timestamp: new Date().toISOString(),
      text: 'hi',
      raw: null,
    };
    assert.equal(validateInvokeEvent(ev).valid, true);
    assert.equal(validateInvokeEvent({ ...ev, eventSeq: 0 }).valid, false);

    const resData = {
      runId: 'run-1',
      callId: 'call-1',
      parentCallId: null,
      attempt: 1,
      profileName: 'agy-neon',
      driverKind: 'agy-cli',
      model: 'gemini-4-neon-high',
      sessionId: 'conv-1',
      exitCode: 0,
      durationMs: 120,
      outputText: 'done',
      structuredOutput: null,
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        thinkingTokens: null,
        cacheReadTokens: null,
        totalTokens: 15,
      },
      stderrSummary: null,
      metadata: { agent: 'planner' },
    };
    assert.equal(validateInvokeResultData(resData).valid, true);
    assert.equal(
      validateInvokeResultData({ ...resData, usage: { ...resData.usage, inputTokens: -1 } }).valid,
      false
    );
    const missingStructured = { ...resData };
    delete missingStructured.structuredOutput;
    assert.equal(validateInvokeResultData(missingStructured).valid, false);

    const logRec = {
      seq: 1,
      ts: new Date().toISOString(),
      runId: 'run-1',
      callId: 'call-1',
      event: 'call_end',
      payload: createEnvelope(RESPONSE_CODES.OK, 'ok', resData),
    };
    assert.equal(validateLogRecord(logRec).valid, true);
    assert.equal(validateLogRecord({ ...logRec, event: 'flow_resume', payload: { runId: 'run-1' } }).valid, true);
    assert.equal(validateLogRecord({ ...logRec, event: 'watchdog_recovery', payload: { attempt: 1 } }).valid, true);
    assert.equal(validateLogRecord({ ...logRec, event: 'unknown' }).valid, false);

    // FlowRunRequest resume & recovery fields validation
    const baseFlowReq = {
      cwd: '/tmp',
      flow: { id: 'f1', prompt: 'do work' },
      eval: { command: 'node', args: ['-v'] },
    };
    assert.equal(
      validateFlowRunRequest({
        ...baseFlowReq,
        resumeRunId: 'run-prev-1',
        resetToBest: true,
        resumeGuidance: 'check error',
        strategy: { maxRecoveryAttempts: 2, fallbackProfiles: ['stub'] },
      }).valid,
      true
    );
    assert.equal(validateFlowRunRequest({ ...baseFlowReq, resetToBest: true }).valid, false);
    assert.equal(
      validateFlowRunRequest({ ...baseFlowReq, runId: 'a', resumeRunId: 'b' }).valid,
      false
    );
    assert.equal(
      validateFlowRunRequest({ ...baseFlowReq, strategy: { maxRecoveryAttempts: -1 } }).valid,
      false
    );
    assert.equal(
      validateFlowRunRequest({ ...baseFlowReq, strategy: { fallbackProfiles: [''] } }).valid,
      false
    );
  });
});

describe('user-level config store (~/.ddo-swarm isolation)', () => {
  let tmpHome = '';
  const prevHome = process.env.DDO_SWARM_HOME;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ddo-swarm-home-'));
    process.env.DDO_SWARM_HOME = tmpHome;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.DDO_SWARM_HOME;
    else process.env.DDO_SWARM_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('falls back to builtin default without writing to disk', () => {
    const loaded = loadConfig();
    assert.equal(loaded.code, RESPONSE_CODES.OK);
    assert.equal(loaded.data.source, 'builtin-default');
    assert.equal(fs.existsSync(path.join(tmpHome, 'config.json')), false);
  });

  it('supports init -> set -> use -> list -> remove and guards activeProfile', () => {
    const init1 = initConfig();
    assert.equal(init1.code, RESPONSE_CODES.OK);
    assert.equal(fs.existsSync(path.join(tmpHome, 'config.json')), true);

    // Duplicate init without force is rejected with 40002
    assert.equal(initConfig().code, RESPONSE_CODES.INVALID_CONFIG);
    assert.equal(initConfig({ force: true }).code, RESPONSE_CODES.OK);

    // Add a custom profile and activate it
    const added = setProfile('agy-fast', {
      kind: 'agy-cli',
      model: 'gemini-4-hydrogen-low',
      options: { effort: 'low', mode: 'plan' },
      activate: true,
    });
    assert.equal(added.code, RESPONSE_CODES.OK);
    assert.equal(added.data.activeProfile, 'agy-fast');

    // Guard active profile from removal and disabling
    assert.equal(removeProfile('agy-fast').code, RESPONSE_CODES.INVALID_CONFIG);
    assert.equal(setProfile('agy-fast', { enabled: false }).code, RESPONSE_CODES.INVALID_CONFIG);

    // Switch back and remove
    assert.equal(useProfile('stub').code, RESPONSE_CODES.OK);
    assert.equal(removeProfile('agy-fast').code, RESPONSE_CODES.OK);
    assert.equal(useProfile('missing').code, RESPONSE_CODES.PROFILE_OR_DRIVER_NOT_FOUND);

    const listed = listProfiles();
    assert.equal(listed.code, RESPONSE_CODES.OK);
    assert.equal(listed.data.activeProfile, 'stub');
    assert.equal(listed.data.source, 'user');
  });

  it('returns 40401 when explicit --config does not exist', () => {
    const missing = loadConfig({ configPath: path.join(tmpHome, 'does-not-exist.json') });
    assert.equal(missing.code, RESPONSE_CODES.FILE_NOT_FOUND);
  });

  it('smoothly loads legacy config.json without prompts field and validates prompts schema', () => {
    const legacyCfg = buildDefaultConfig();
    delete legacyCfg.prompts;
    const legacyPath = path.join(tmpHome, 'legacy.json');
    fs.writeFileSync(legacyPath, JSON.stringify(legacyCfg, null, 2), 'utf8');

    const loaded = loadConfig({ configPath: legacyPath });
    assert.equal(loaded.code, RESPONSE_CODES.OK);
    assert.equal(loaded.data.config.prompts.locale, 'zh-CN');
    assert.equal(loaded.data.config.prompts.templateFile, null);
    assert.deepEqual(loaded.data.config.prompts.templates, {});

    assert.equal(
      validateSwarmConfig({
        ...legacyCfg,
        prompts: { locale: 'en-US' },
      }).valid,
      false
    );
    assert.equal(
      validateSwarmConfig({
        ...legacyCfg,
        prompts: { templates: { 'nonexistent.key': 'abc' } },
      }).valid,
      false
    );
  });
});
