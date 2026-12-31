import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RESPONSE_CODES, createEnvelope } from '../src/contracts/schemas.js';
import { agyCliDriver, parseAgyStreamLine } from '../src/provider/drivers/agy-cli.js';
import { createDriverRegistry } from '../src/provider/registry.js';

function makeBaseConfig() {
  return {
    schemaVersion: '1',
    activeProfile: 'stub-a',
    logDir: '/tmp/ddo-swarm-unused',
    defaultTimeoutMs: 5000,
    profiles: {
      'stub-a': {
        kind: 'stub',
        command: null,
        model: 'model-a',
        timeoutMs: null,
        enabled: true,
        options: {
          delayMs: 25,
          events: [
            { type: 'system', text: 'start-a', raw: null },
            { type: 'text', text: 'chunk-a', raw: null },
          ],
          outputText: 'result-a',
        },
      },
      'stub-b': {
        kind: 'stub',
        command: null,
        model: 'model-b',
        timeoutMs: null,
        enabled: true,
        options: {
          delayMs: 5,
          events: [{ type: 'text', text: 'chunk-b', raw: null }],
          outputText: 'result-b',
        },
      },
      'stub-timeout': {
        kind: 'stub',
        command: null,
        model: null,
        timeoutMs: 20,
        enabled: true,
        options: { delayMs: 200 },
      },
      'stub-missing': {
        kind: 'stub',
        command: null,
        model: null,
        timeoutMs: null,
        enabled: true,
        options: { simulateCode: RESPONSE_CODES.CLI_BINARY_MISSING, errorMessage: 'agy not found' },
      },
      'stub-fail': {
        kind: 'stub',
        command: null,
        model: null,
        timeoutMs: null,
        enabled: true,
        options: {
          simulateCode: RESPONSE_CODES.CLI_EXEC_FAILED,
          exitCode: 2,
          stderrSummary: 'boom',
        },
      },
      'agy-dev': {
        kind: 'agy-cli',
        command: null,
        model: 'gemini-helium-high',
        timeoutMs: null,
        enabled: true,
        options: {
          effort: 'high',
          mode: 'accept-edits',
          sandbox: true,
          disableSlashCommands: true,
          noServer: true,
          extraArgs: ['--project', 'demo'],
        },
      },
    },
  };
}

describe('agy-cli command building & NDJSON parsing', () => {
  it('builds official agy flags with per-call model override and zero proxy flags', () => {
    const config = makeBaseConfig();
    const request = {
      runId: 'run-1',
      callId: 'call-1',
      parentCallId: null,
      attempt: 1,
      profileName: 'agy-dev',
      model: 'gemini-4-neon-high',
      sessionId: 'conv-prev',
      cwd: '/tmp/work',
      timeoutMs: 60000,
      input: {
        prompt: 'summarize files',
        systemPrompt: 'read only',
        contextFiles: ['README.md'],
        outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
      },
      metadata: {},
      signal: null,
    };
    const { command, args } = agyCliDriver.buildCommand(request, config.profiles['agy-dev']);
    assert.equal(command, 'agy');
    assert.equal(args[0], '-p');
    assert.ok(args[1].includes('系统指令：\nread only'));
    assert.ok(args[1].includes('上下文文件：\n- README.md'));
    assert.ok(!args[1].includes('System instructions:'));
    assert.ok(!args[1].includes('Context files:'));
    assert.ok(args[1].includes('summarize files'));

    // Supports custom prompt templates override
    const customCmd = agyCliDriver.buildCommand(request, config.profiles['agy-dev'], {
      'driver.systemInstructions': '【系统约束】\n{{systemPrompt}}',
      'driver.contextFiles': '【参考文件】\n{{contextFiles}}',
    });
    assert.ok(customCmd.args[1].includes('【系统约束】\nread only'));
    assert.ok(customCmd.args[1].includes('【参考文件】\n- README.md'));
    assert.ok(args.includes('--output-format'));
    assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
    assert.equal(args[args.indexOf('--model') + 1], 'gemini-4-neon-high');
    assert.equal(args[args.indexOf('--effort') + 1], 'high');
    assert.equal(args[args.indexOf('--mode') + 1], 'accept-edits');
    assert.equal(args[args.indexOf('--resume') + 1], 'conv-prev');
    assert.ok(args.includes('--json-schema'));
    assert.ok(args.includes('--add-dir'));
    assert.ok(args.includes('--sandbox'));
    assert.ok(args.includes('--disable-slash-commands'));
    assert.ok(args.includes('--no-server'));
    assert.equal(args[args.indexOf('--print-timeout') + 1], '60000ms');
    assert.ok(args.includes('--project'));
    // Zero proxy flags
    assert.ok(!args.some((a) => /proxy|base-url/i.test(a)));
  });

  it('parses init, step_update, result, and non-JSON lines safely', () => {
    const init = parseAgyStreamLine(
      JSON.stringify({ event: 'init', conversation_id: 'conv-abc' })
    );
    assert.equal(init.type, 'system');
    assert.equal(init.sessionId, 'conv-abc');

    const delta = parseAgyStreamLine(
      JSON.stringify({
        event: 'step_update',
        step_update: { conversation_id: 'conv-abc', step_type: 'model', text_delta: 'hello' },
      })
    );
    assert.equal(delta.type, 'text');
    assert.equal(delta.textDelta, 'hello');

    const tool = parseAgyStreamLine(
      JSON.stringify({
        event: 'step_update',
        step_update: { step_type: 'tool', state: 'ACTIVE' },
      })
    );
    assert.equal(tool.type, 'tool_use');

    const result = parseAgyStreamLine(
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'conv-abc',
          status: 'SUCCESS',
          structured_output: { version: '1.0.0' },
          usage: {
            input_tokens: 100,
            output_tokens: 20,
            thinking_tokens: 15,
            total_tokens: 135,
          },
        },
      })
    );
    assert.equal(result.terminalStatus, 'SUCCESS');
    assert.deepEqual(result.structuredOutput, { version: '1.0.0' });
    assert.deepEqual(result.usage, {
      inputTokens: 100,
      outputTokens: 20,
      thinkingTokens: 15,
      cacheReadTokens: null,
      totalTokens: 135,
    });

    const plain = parseAgyStreamLine('non-json plain line');
    assert.equal(plain.type, 'text');
    assert.equal(plain.raw, 'non-json plain line');
    assert.equal(plain.textDelta, 'non-json plain line');

    const denied = parseAgyStreamLine(
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'conv-denied',
          status: 'SUCCESS',
          response: '',
          denied_actions: [{ action: 'command', display_name: 'Bash' }],
        },
      })
    );
    assert.deepEqual(denied.deniedActions, ['command(Bash)']);
  });
});

describe('Layer 1 registry & multi-call correlation', () => {
  it('routes concurrent calls under the same runId without cross-talk', async () => {
    const config = makeBaseConfig();
    const registry = createDriverRegistry();
    const eventsByCall = new Map();

    const collect = (ev) => {
      if (!eventsByCall.has(ev.callId)) eventsByCall.set(ev.callId, []);
      eventsByCall.get(ev.callId).push(ev);
    };

    const [resA, resB] = await Promise.all([
      registry.invoke(
        config,
        {
          runId: 'shared-run',
          callId: 'call-a',
          parentCallId: null,
          attempt: 1,
          profileName: 'stub-a',
          model: 'override-a',
          sessionId: null,
          cwd: '/tmp',
          timeoutMs: 1000,
          input: { prompt: 'task A', systemPrompt: null, contextFiles: [], outputSchema: null },
          metadata: { agent: 'planner' },
          signal: null,
        },
        collect
      ),
      registry.invoke(
        config,
        {
          runId: 'shared-run',
          callId: 'call-b',
          parentCallId: 'call-a',
          attempt: 1,
          profileName: 'stub-b',
          model: null,
          sessionId: null,
          cwd: '/tmp',
          timeoutMs: 1000,
          input: { prompt: 'task B', systemPrompt: null, contextFiles: [], outputSchema: null },
          metadata: { agent: 'executor' },
          signal: null,
        },
        collect
      ),
    ]);

    assert.equal(resA.code, RESPONSE_CODES.OK);
    assert.equal(resB.code, RESPONSE_CODES.OK);
    assert.equal(resA.data.callId, 'call-a');
    assert.equal(resA.data.model, 'override-a');
    assert.equal(resA.data.outputText, 'result-a');
    assert.equal(resB.data.callId, 'call-b');
    assert.equal(resB.data.parentCallId, 'call-a');
    assert.equal(resB.data.model, 'model-b');
    assert.equal(resB.data.outputText, 'result-b');

    assert.deepEqual(
      eventsByCall.get('call-a').map((e) => e.eventSeq),
      [1, 2]
    );
    assert.deepEqual(
      eventsByCall.get('call-b').map((e) => e.eventSeq),
      [1]
    );
    assert.ok(eventsByCall.get('call-a').every((e) => e.runId === 'shared-run' && e.callId === 'call-a'));
    assert.ok(eventsByCall.get('call-b').every((e) => e.runId === 'shared-run' && e.callId === 'call-b'));
  });

  it('supports registering a custom driver without modifying upper layers', async () => {
    const registry = createDriverRegistry();
    assert.equal(registry.register({ kind: 'broken' }).code, RESPONSE_CODES.INVALID_DRIVER_PLUGIN);

    const reg = registry.register({
      kind: 'custom-mock',
      buildCommand: () => null,
      execute: async (req, profile, onEvent) => {
        onEvent({ type: 'text', timestamp: new Date().toISOString(), text: 'custom ok', raw: null });
        return createEnvelope(RESPONSE_CODES.OK, 'ok', {
          runId: req.runId,
          callId: req.callId,
          parentCallId: req.parentCallId,
          attempt: req.attempt,
          profileName: req.profileName,
          driverKind: 'custom-mock',
          model: req.model ?? profile.model,
          sessionId: null,
          exitCode: 0,
          durationMs: 1,
          outputText: 'custom ok',
          structuredOutput: null,
          usage: null,
          stderrSummary: null,
          metadata: req.metadata,
        });
      },
    });
    assert.equal(reg.code, RESPONSE_CODES.OK);
    assert.ok(registry.listKinds().includes('custom-mock'));

    const config = {
      schemaVersion: '1',
      activeProfile: 'custom',
      logDir: '/tmp/unused',
      defaultTimeoutMs: 5000,
      profiles: {
        custom: { kind: 'custom-mock', command: null, model: 'c1', timeoutMs: null, enabled: true, options: {} },
      },
    };
    const res = await registry.invoke(config, {
      runId: 'run-c',
      callId: 'call-c',
      parentCallId: null,
      attempt: 1,
      profileName: 'custom',
      model: null,
      sessionId: null,
      cwd: '/tmp',
      timeoutMs: 1000,
      input: { prompt: 'hi', systemPrompt: null, contextFiles: [], outputSchema: null },
      metadata: {},
      signal: null,
    });
    assert.equal(res.code, RESPONSE_CODES.OK);
    assert.equal(res.data.driverKind, 'custom-mock');
    assert.equal(res.data.outputText, 'custom ok');
  });

  it('handles stub timeout, abort, binary missing, and exec failure codes', async () => {
    const config = makeBaseConfig();
    const registry = createDriverRegistry();
    const baseReq = {
      runId: 'run-err',
      parentCallId: null,
      attempt: 1,
      model: null,
      sessionId: null,
      cwd: '/tmp',
      input: { prompt: 'x', systemPrompt: null, contextFiles: [], outputSchema: null },
      metadata: {},
    };

    const to = await registry.invoke(config, {
      ...baseReq,
      callId: 'c-to',
      profileName: 'stub-timeout',
      timeoutMs: 20,
      signal: null,
    });
    assert.equal(to.code, RESPONSE_CODES.CLI_TIMEOUT);
    assert.equal(to.data.exitCode, null);

    const ac = new AbortController();
    ac.abort();
    const ab = await registry.invoke(config, {
      ...baseReq,
      callId: 'c-ab',
      profileName: 'stub-a',
      timeoutMs: 1000,
      signal: ac.signal,
    });
    assert.equal(ab.code, RESPONSE_CODES.CLI_ABORTED);

    const miss = await registry.invoke(config, {
      ...baseReq,
      callId: 'c-miss',
      profileName: 'stub-missing',
      timeoutMs: 1000,
      signal: null,
    });
    assert.equal(miss.code, RESPONSE_CODES.CLI_BINARY_MISSING);

    const fail = await registry.invoke(config, {
      ...baseReq,
      callId: 'c-fail',
      profileName: 'stub-fail',
      timeoutMs: 1000,
      signal: null,
    });
    assert.equal(fail.code, RESPONSE_CODES.CLI_EXEC_FAILED);
    assert.equal(fail.data.exitCode, 2);
    assert.equal(fail.data.stderrSummary, 'boom');
  });
});
