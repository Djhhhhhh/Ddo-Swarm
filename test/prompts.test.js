import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PROMPT_LOCALE,
  PROMPT_TEMPLATE_KEYS,
  RESPONSE_CODES,
  SUPPORTED_PROMPT_LOCALES,
} from '../src/contracts/schemas.js';
import {
  BUILTIN_PROMPT_PACKS,
  getDefaultPromptTemplates,
  renderPromptTemplate,
  resolvePromptCatalog,
} from '../src/prompts/catalog.js';
import { buildDispatchedTaskInput } from '../src/flow/atomic-flow.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '../bin/ddo-swarm.js');

function runCli(args, swarmHome) {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    env: { ...process.env, DDO_SWARM_HOME: swarmHome },
    encoding: 'utf8',
    timeout: 15000,
  });
  let json = null;
  const out = (res.stdout ?? '').trim();
  if (out.startsWith('{')) {
    json = JSON.parse(out);
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

describe('Prompt catalog, layered overrides & single-pass rendering', () => {
  it('maintains complete builtin zh-CN templates and reserves 1.0.0 multi-language extension', () => {
    assert.equal(DEFAULT_PROMPT_LOCALE, 'zh-CN');
    assert.deepEqual([...SUPPORTED_PROMPT_LOCALES], ['zh-CN']);

    const zhPack = BUILTIN_PROMPT_PACKS['zh-CN'];
    assert.ok(zhPack);
    for (const key of PROMPT_TEMPLATE_KEYS) {
      assert.equal(typeof zhPack[key], 'string', `missing builtin zh-CN key: ${key}`);
      assert.ok(zhPack[key].trim().length > 0, `empty builtin zh-CN key: ${key}`);
    }

    // Verify rendered default dispatch prompt uses Chinese headings and zero English template boilerplate
    const dispatched = buildDispatchedTaskInput(
      {
        id: 'opt-1',
        name: '查询优化',
        prompt: '优化索引扫描性能',
        rules: ['不要修改受保护目录'],
      },
      {
        stepIndex: 2,
        bestMetric: 80,
        metricName: 'qps',
        metricDirection: 'higher_is_better',
        lastFeedback: '验收通过：qps=80（已建立基线）',
        lastVerdictClass: 'PASS_IMPROVED',
      }
    );
    assert.ok(dispatched.prompt.includes('# 原子流派发：查询优化（第 2 步）'));
    assert.ok(dispatched.prompt.includes('## 护栏与规则'));
    assert.ok(dispatched.prompt.includes('## 目标指标'));
    assert.ok(dispatched.prompt.includes('越高越好（higher_is_better）'));
    assert.ok(dispatched.prompt.includes('## 上一步客观反馈（PASS_IMPROVED）'));
    assert.ok(!dispatched.prompt.includes('AtomicFlow Dispatch'));
    assert.ok(!dispatched.prompt.includes('Guardrails & Rules'));
    assert.ok(!dispatched.prompt.includes('Objective Metric'));
    assert.ok(!dispatched.prompt.includes('Previous Step Objective Feedback'));
  });

  it('prevents secondary placeholder injection via single-pass rendering', () => {
    const rendered = renderPromptTemplate('反馈={{feedback}}；指标={{metricName}}', {
      feedback: '错误输出中意外包含 {{metricName}} 字面量',
      metricName: 'score',
    });
    assert.equal(rendered, '反馈=错误输出中意外包含 {{metricName}} 字面量；指标=score');
  });

  it('enforces 5-layer precedence and supports flat & structured external template files', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ddo-swarm-prompts-'));
    try {
      const globalFile = path.join(tmp, 'global-prompts.json');
      fs.writeFileSync(
        globalFile,
        JSON.stringify({
          locale: 'zh-CN',
          templates: {
            'dispatch.header': '[全局文件] {{flowTitle}} #{{stepIndex}}',
            'driver.systemInstructions': '[全局文件-系统]\n{{systemPrompt}}',
            'eval.passed': '[全局文件-通过]',
          },
        }),
        'utf8'
      );

      const overrideFile = path.join(tmp, 'run-prompts.json');
      fs.writeFileSync(
        overrideFile,
        JSON.stringify({
          'dispatch.header': '[运行文件] {{flowTitle}} #{{stepIndex}}',
          'eval.passed': '[运行文件-通过]',
        }),
        'utf8'
      );

      const res = resolvePromptCatalog(
        {
          locale: 'zh-CN',
          templateFile: './global-prompts.json',
          templates: {
            'driver.systemInstructions': '[全局内联-系统]\n{{systemPrompt}}',
            'eval.passed': '[全局内联-通过]',
          },
        },
        {
          configBaseDir: tmp,
          overridePrompts: {
            templateFile: './run-prompts.json',
            templates: {
              'dispatch.header': '[运行内联] {{flowTitle}} #{{stepIndex}}',
            },
          },
          overrideBaseDir: tmp,
        }
      );

      assert.equal(res.code, RESPONSE_CODES.OK);
      const d = /** @type {any} */ (res.data);
      assert.equal(d.locale, 'zh-CN');
      // Layer 5 wins: override inline
      assert.equal(d.templates['dispatch.header'], '[运行内联] {{flowTitle}} #{{stepIndex}}');
      assert.equal(d.sources['dispatch.header'], 'override-inline');
      // Layer 4 beats Layer 3: override file beats global inline
      assert.equal(d.templates['eval.passed'], '[运行文件-通过]');
      assert.equal(d.sources['eval.passed'], 'override-file');
      // Layer 3 beats Layer 2: global inline beats global file
      assert.equal(d.templates['driver.systemInstructions'], '[全局内联-系统]\n{{systemPrompt}}');
      assert.equal(d.sources['driver.systemInstructions'], 'inline');
      // Unoverridden falls back to Layer 1: builtin zh-CN
      assert.equal(d.templates['driver.contextFiles'], getDefaultPromptTemplates()['driver.contextFiles']);
      assert.equal(d.sources['driver.contextFiles'], 'builtin');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects unsupported locales, unknown keys, missing files, and invalid JSON files', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ddo-swarm-prompts-err-'));
    try {
      const badLocale = resolvePromptCatalog({ locale: /** @type {any} */ ('en-US') });
      assert.equal(badLocale.code, RESPONSE_CODES.INVALID_CONFIG);

      const badOverrideLocale = resolvePromptCatalog(undefined, {
        overridePrompts: { locale: /** @type {any} */ ('ja-JP') },
      });
      assert.equal(badOverrideLocale.code, RESPONSE_CODES.INVALID_REQUEST);

      const missingFile = resolvePromptCatalog(
        { templateFile: './nonexistent.json' },
        { configBaseDir: tmp }
      );
      assert.equal(missingFile.code, RESPONSE_CODES.FILE_NOT_FOUND);

      const brokenJsonPath = path.join(tmp, 'broken.json');
      fs.writeFileSync(brokenJsonPath, '{not json', 'utf8');
      const brokenRes = resolvePromptCatalog(
        { templateFile: brokenJsonPath },
        { configBaseDir: tmp }
      );
      assert.equal(brokenRes.code, RESPONSE_CODES.INVALID_CONFIG);

      const badKeyPath = path.join(tmp, 'bad-key.json');
      fs.writeFileSync(badKeyPath, JSON.stringify({ 'unknown.key': 'abc' }), 'utf8');
      const badKeyRes = resolvePromptCatalog(undefined, {
        overridePrompts: { templateFile: badKeyPath },
        overrideBaseDir: tmp,
      });
      assert.equal(badKeyRes.code, RESPONSE_CODES.INVALID_REQUEST);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('CLI `ddo-swarm config prompts` lifecycle', () => {
  let tmpHome = '';

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ddo-swarm-cli-prompts-'));
  });

  afterEach(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('supports list, set (inline & file), unset, reset, and rejects invalid arguments', () => {
    // Default list works without config.json on disk
    const defList = runCli(['config', 'prompts', 'list', '--json'], tmpHome);
    assert.equal(defList.status, 0);
    assert.equal(defList.json.code, RESPONSE_CODES.OK);
    assert.equal(defList.json.data.locale, 'zh-CN');
    assert.equal(defList.json.data.templates.length, PROMPT_TEMPLATE_KEYS.length);
    assert.ok(defList.json.data.templates.every((t) => t.source === 'builtin'));

    // Human-readable text list
    const textList = runCli(['config', 'prompts'], tmpHome);
    assert.equal(textList.status, 0);
    assert.ok(textList.stdout.includes('Prompt locale: zh-CN'));
    assert.ok(textList.stdout.includes('dispatch.header'));

    // Set inline override
    const setInline = runCli(
      [
        'config',
        'prompts',
        'set',
        '--key',
        'dispatch.header',
        '--value',
        '# 自定义派发：{{flowTitle}}（第 {{stepIndex}} 轮）',
        '--json',
      ],
      tmpHome
    );
    assert.equal(setInline.status, 0);
    assert.equal(setInline.json.data.overrides['dispatch.header'], '# 自定义派发：{{flowTitle}}（第 {{stepIndex}} 轮）');

    // Bind external template file
    const extFile = path.join(tmpHome, 'custom-prompts.json');
    fs.writeFileSync(
      extFile,
      JSON.stringify({ 'driver.systemInstructions': '【规则】\n{{systemPrompt}}' }),
      'utf8'
    );
    const setFile = runCli(['config', 'prompts', 'set', '--file', extFile, '--json'], tmpHome);
    assert.equal(setFile.status, 0);
    assert.equal(setFile.json.data.templateFile, extFile);
    const sysEntry = setFile.json.data.templates.find((t) => t.key === 'driver.systemInstructions');
    assert.equal(sysEntry.source, 'file');
    assert.equal(sysEntry.value, '【规则】\n{{systemPrompt}}');

    // Unset inline key -> falls back to builtin
    const unsetRes = runCli(['config', 'prompts', 'unset', 'dispatch.header', '--json'], tmpHome);
    assert.equal(unsetRes.status, 0);
    assert.equal(unsetRes.json.data.overrides['dispatch.header'], undefined);
    const hdrEntry = unsetRes.json.data.templates.find((t) => t.key === 'dispatch.header');
    assert.equal(hdrEntry.source, 'builtin');

    // Clear file
    const clearFile = runCli(['config', 'prompts', 'set', '--clear-file', '--json'], tmpHome);
    assert.equal(clearFile.status, 0);
    assert.equal(clearFile.json.data.templateFile, null);

    // Reset all
    const resetRes = runCli(['config', 'prompts', 'reset', '--json'], tmpHome);
    assert.equal(resetRes.status, 0);
    assert.deepEqual(resetRes.json.data.overrides, {});
    assert.equal(resetRes.json.data.templateFile, null);

    // Usage errors (40001 -> exit 2)
    assert.equal(runCli(['config', 'prompts', 'set', '--json'], tmpHome).status, 2);
    assert.equal(runCli(['config', 'prompts', 'set', '--key', 'dispatch.header', '--json'], tmpHome).status, 2);
    assert.equal(
      runCli(['config', 'prompts', 'set', '--file', extFile, '--clear-file', '--json'], tmpHome).status,
      2
    );
    assert.equal(runCli(['config', 'prompts', 'unset', '--json'], tmpHome).status, 2);

    // Config errors (40002 -> exit 1) and missing file (40401 -> exit 1)
    const badLocale = runCli(['config', 'prompts', 'set', '--locale', 'en-US', '--json'], tmpHome);
    assert.equal(badLocale.status, 1);
    assert.equal(badLocale.json.code, RESPONSE_CODES.INVALID_CONFIG);

    const badKey = runCli(
      ['config', 'prompts', 'set', '--key', 'bad.key', '--value', 'x', '--json'],
      tmpHome
    );
    assert.equal(badKey.status, 1);
    assert.equal(badKey.json.code, RESPONSE_CODES.INVALID_CONFIG);

    const missingFile = runCli(
      ['config', 'prompts', 'set', '--file', path.join(tmpHome, 'missing.json'), '--json'],
      tmpHome
    );
    assert.equal(missingFile.status, 1);
    assert.equal(missingFile.json.code, RESPONSE_CODES.FILE_NOT_FOUND);
  });
});
