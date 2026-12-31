import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_PROMPT_LOCALE,
  PROMPT_TEMPLATE_KEYS,
  RESPONSE_CODES,
  SUPPORTED_PROMPT_LOCALES,
  createEnvelope,
} from '../contracts/schemas.js';
import {
  isPlainObject,
  validatePromptTemplatesMap,
  validatePromptsConfig,
} from '../contracts/validate.js';

/**
 * Built-in language packs for runtime execution prompts and feedback summaries.
 * Currently maintains only `zh-CN`; designed for clean multi-language pack registration in 1.0.0.
 */
export const BUILTIN_PROMPT_PACKS = Object.freeze({
  'zh-CN': Object.freeze({
    'dispatch.header': '# 原子流派发：{{flowTitle}}（第 {{stepIndex}} 步）',
    'dispatch.rulesSection': '## 护栏与规则\n{{rules}}',
    'dispatch.metricSection':
      '## 目标指标\n- 指标名称：{{metricName}}\n- 优化方向：{{metricDirection}}\n- 当前最优：{{bestMetric}}',
    'dispatch.metricNone': '暂无',
    'dispatch.metricDirectionHigher': '越高越好（higher_is_better）',
    'dispatch.metricDirectionLower': '越低越好（lower_is_better）',
    'dispatch.feedbackSection': '## 上一步客观反馈（{{verdictClass}}）\n{{feedback}}',
    'dispatch.priorVerdictFallback': '上一步',
    'dispatch.noChangeHint':
      '注意：上一步未对代码仓产生任何文件改动（代码树哈希未变化）。请勿停留在只读探测，务必直接创建或修改目标文件后再结束本步。',
    'dispatch.driverWarningHint':
      '注意：上一步子代理运行时出现环境/工具警告：{{warning}}。请避开受限操作，改用可直接编辑文件的方案完成任务。',
    'dispatch.recoverySection':
      '## 看门狗纠偏指令（第 {{attempt}}/{{maxAttempts}} 次同 Run 恢复 · 触发原因：{{reason}}）\n{{guidance}}',
    'dispatch.resumeSection': '## 原 Run 续跑补充指令\n{{guidance}}',
    'driver.systemInstructions': '系统指令：\n{{systemPrompt}}',
    'driver.contextFiles': '上下文文件：\n{{contextFiles}}',
    'eval.tamperedBefore': '验收前检测到受保护的验收资产被篡改：{{paths}}',
    'eval.tamperedDuring': '验收期间检测到受保护的验收资产被修改：{{paths}}',
    'eval.tamperedOnDriverFailure': '子代理调用失败期间检测到受保护的验收资产被篡改：{{paths}}',
    'eval.driverError': '驱动调用异常 [{{code}}]：{{message}}',
    'eval.processOutcome': '验收命令执行异常：{{outcome}}',
    'eval.terminatedBySignal': '验收进程被信号终止',
    'eval.exitedNonZero': '验收命令异常退出，退出码：{{exitCode}}',
    'eval.passed': '验收通过',
    'eval.metricExtractFailed': '验收命令退出码为 0，但未能从标准输出中提取指标“{{metricName}}”',
    'eval.metricBaseline': '已建立基线',
    'eval.metricDelta': '变化量={{delta}}，对比最优={{bestMetric}}',
    'eval.metricPassed': '验收通过：{{metricName}}={{metricValue}}（{{deltaText}}）',
    'eval.metricRegressed': '指标退化：{{metricName}}={{metricValue}}，当前最优={{bestMetric}}',
  }),
});

/**
 * Expand a leading `~/` to the current user's home directory.
 * @param {string} targetPath
 * @returns {string}
 */
function expandHome(targetPath) {
  if (targetPath === '~') return os.homedir();
  if (targetPath.startsWith('~/')) {
    return path.join(os.homedir(), targetPath.slice(2));
  }
  return targetPath;
}

/**
 * Resolve a template file path (expanding `~/` and resolving relative paths against baseDir).
 * @param {string} filePath
 * @param {string} [baseDir]
 * @returns {string}
 */
export function resolveTemplateFilePath(filePath, baseDir = process.cwd()) {
  const expanded = expandHome(filePath.trim());
  return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(baseDir, expanded);
}

/**
 * Return a shallow copy of the built-in default prompt templates for a locale.
 * @param {string} [locale]
 * @returns {Record<string, string>}
 */
export function getDefaultPromptTemplates(locale = DEFAULT_PROMPT_LOCALE) {
  const pack =
    BUILTIN_PROMPT_PACKS[/** @type {keyof typeof BUILTIN_PROMPT_PACKS} */ (locale)] ??
    BUILTIN_PROMPT_PACKS[DEFAULT_PROMPT_LOCALE];
  return { ...pack };
}

/**
 * Normalize a raw PromptsConfig (or undefined) into a canonical object without losing raw paths.
 * @param {import('../contracts/schemas.js').PromptsConfig | null | undefined} raw
 * @returns {{ locale: 'zh-CN', templateFile: string | null, templates: Record<string, string> }}
 */
export function normalizePromptsConfig(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      locale: DEFAULT_PROMPT_LOCALE,
      templateFile: null,
      templates: {},
    };
  }
  return {
    locale: /** @type {'zh-CN'} */ (raw.locale ?? DEFAULT_PROMPT_LOCALE),
    templateFile: raw.templateFile ?? null,
    templates: raw.templates ? { ...raw.templates } : {},
  };
}

/**
 * Single-pass placeholder renderer (`{{varName}}`).
 * Substituted values are never re-interpolated, preventing secondary template injection.
 *
 * @param {string} template
 * @param {Record<string, string | number | null | undefined>} [vars]
 * @returns {string}
 */
export function renderPromptTemplate(template, vars = {}) {
  return String(template).replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (match, key) => {
    if (Object.prototype.hasOwnProperty.call(vars, key) && vars[key] !== undefined && vars[key] !== null) {
      return String(vars[key]);
    }
    return match;
  });
}

/**
 * Load and validate an external JSON prompt template file.
 * Supports either:
 * 1. Structured pack format: `{ "locale"?: "zh-CN", "templates": { "<key>": "<text>" } }`
 * 2. Flat override map format: `{ "<key>": "<text>" }`
 *
 * @param {string} filePath
 * @param {{ baseDir?: string, invalidCode?: number }} [opts]
 * @returns {import('../contracts/schemas.js').ResponseEnvelope}
 */
export function loadPromptTemplateFile(filePath, opts = {}) {
  const invalidCode = opts.invalidCode ?? RESPONSE_CODES.INVALID_CONFIG;
  const resolvedPath = resolveTemplateFilePath(filePath, opts.baseDir ?? process.cwd());

  if (!fs.existsSync(resolvedPath)) {
    return createEnvelope(
      RESPONSE_CODES.FILE_NOT_FOUND,
      `prompt template file not found: ${resolvedPath}`,
      { path: resolvedPath }
    );
  }

  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(resolvedPath, 'utf8'));
  } catch (err) {
    return createEnvelope(invalidCode, 'failed to parse prompt template file JSON', {
      path: resolvedPath,
      reason: err instanceof Error ? err.message : String(err),
    });
  }

  if (!isPlainObject(parsed)) {
    return createEnvelope(invalidCode, 'prompt template file must contain a JSON object', {
      path: resolvedPath,
    });
  }

  /** @type {string | null} */
  let fileLocale = null;
  /** @type {Record<string, string>} */
  let templates = {};

  if ('templates' in parsed || 'locale' in parsed) {
    const errors = [];
    for (const key of Object.keys(parsed)) {
      if (key !== 'locale' && key !== 'templates') {
        errors.push(`prompt template file contains unsupported top-level key "${key}"`);
      }
    }
    if (parsed.locale !== undefined) {
      if (
        typeof parsed.locale !== 'string' ||
        !SUPPORTED_PROMPT_LOCALES.includes(/** @type {any} */ (parsed.locale))
      ) {
        errors.push(
          `locale must be one of ${SUPPORTED_PROMPT_LOCALES.join('|')} (multi-language packs planned for 1.0.0)`
        );
      } else {
        fileLocale = parsed.locale;
      }
    }
    if (parsed.templates !== undefined) {
      const mapCheck = validatePromptTemplatesMap(parsed.templates, 'templates');
      errors.push(...mapCheck.errors);
      if (mapCheck.valid) {
        templates = /** @type {Record<string, string>} */ ({ ...parsed.templates });
      }
    }
    if (errors.length > 0) {
      return createEnvelope(invalidCode, 'invalid prompt template file', {
        path: resolvedPath,
        errors,
      });
    }
  } else {
    const mapCheck = validatePromptTemplatesMap(parsed, 'templates');
    if (!mapCheck.valid) {
      return createEnvelope(invalidCode, 'invalid prompt template file', {
        path: resolvedPath,
        errors: mapCheck.errors,
      });
    }
    templates = /** @type {Record<string, string>} */ ({ ...parsed });
  }

  return createEnvelope(RESPONSE_CODES.OK, 'ok', {
    path: resolvedPath,
    locale: fileLocale,
    templates,
  });
}

/**
 * Format merged templates + sources into a stable ordered array for CLI/API output.
 * @param {Record<string, string>} templates
 * @param {Record<string, string>} sources
 */
export function formatPromptTemplatesList(templates, sources) {
  return PROMPT_TEMPLATE_KEYS.map((key) => ({
    key,
    value: templates[key],
    source: sources[key] ?? 'builtin',
  }));
}

/**
 * Resolve effective prompt templates following strict override precedence:
 * builtin zh-CN < global templateFile < global inline templates < override templateFile < override inline templates.
 *
 * @param {import('../contracts/schemas.js').PromptsConfig | null | undefined} configPrompts
 * @param {{
 *   configBaseDir?: string,
 *   overridePrompts?: import('../contracts/schemas.js').PromptsConfig | null,
 *   overrideBaseDir?: string,
 * }} [opts]
 * @returns {import('../contracts/schemas.js').ResponseEnvelope}
 */
export function resolvePromptCatalog(configPrompts, opts = {}) {
  if (configPrompts !== undefined && configPrompts !== null) {
    const cfgCheck = validatePromptsConfig(configPrompts, 'prompts');
    if (!cfgCheck.valid) {
      return createEnvelope(RESPONSE_CODES.INVALID_CONFIG, 'invalid prompts config', {
        errors: cfgCheck.errors,
      });
    }
  }
  if (opts.overridePrompts !== undefined && opts.overridePrompts !== null) {
    const ovCheck = validatePromptsConfig(opts.overridePrompts, 'prompts');
    if (!ovCheck.valid) {
      return createEnvelope(RESPONSE_CODES.INVALID_REQUEST, 'invalid run prompts override', {
        errors: ovCheck.errors,
      });
    }
  }

  const normalizedGlobal = normalizePromptsConfig(configPrompts);
  const normalizedOverride =
    opts.overridePrompts !== undefined && opts.overridePrompts !== null
      ? {
          locale: opts.overridePrompts.locale ?? null,
          templateFile: opts.overridePrompts.templateFile ?? null,
          templates: opts.overridePrompts.templates ? { ...opts.overridePrompts.templates } : {},
        }
      : null;

  const effectiveLocale = normalizedOverride?.locale ?? normalizedGlobal.locale ?? DEFAULT_PROMPT_LOCALE;
  const templates = getDefaultPromptTemplates(effectiveLocale);
  /** @type {Record<string, 'builtin' | 'file' | 'inline' | 'override-file' | 'override-inline'>} */
  const sources = {};
  for (const key of PROMPT_TEMPLATE_KEYS) {
    sources[key] = 'builtin';
  }

  /** @type {string | null} */
  let resolvedTemplateFile = null;
  if (normalizedGlobal.templateFile) {
    const fileRes = loadPromptTemplateFile(normalizedGlobal.templateFile, {
      baseDir: opts.configBaseDir ?? process.cwd(),
      invalidCode: RESPONSE_CODES.INVALID_CONFIG,
    });
    if (fileRes.code !== RESPONSE_CODES.OK || !fileRes.data) return fileRes;
    resolvedTemplateFile = /** @type {any} */ (fileRes.data).path;
    const fileTemplates = /** @type {Record<string, string>} */ (/** @type {any} */ (fileRes.data).templates);
    for (const [k, v] of Object.entries(fileTemplates)) {
      templates[k] = v;
      sources[k] = 'file';
    }
  }

  for (const [k, v] of Object.entries(normalizedGlobal.templates)) {
    templates[k] = v;
    sources[k] = 'inline';
  }

  /** @type {string | null} */
  let resolvedOverrideTemplateFile = null;
  if (normalizedOverride?.templateFile) {
    const ovFileRes = loadPromptTemplateFile(normalizedOverride.templateFile, {
      baseDir: opts.overrideBaseDir ?? process.cwd(),
      invalidCode: RESPONSE_CODES.INVALID_REQUEST,
    });
    if (ovFileRes.code !== RESPONSE_CODES.OK || !ovFileRes.data) return ovFileRes;
    resolvedOverrideTemplateFile = /** @type {any} */ (ovFileRes.data).path;
    const ovFileTemplates = /** @type {Record<string, string>} */ (
      /** @type {any} */ (ovFileRes.data).templates
    );
    for (const [k, v] of Object.entries(ovFileTemplates)) {
      templates[k] = v;
      sources[k] = 'override-file';
    }
  }

  if (normalizedOverride) {
    for (const [k, v] of Object.entries(normalizedOverride.templates)) {
      templates[k] = v;
      sources[k] = 'override-inline';
    }
  }

  return createEnvelope(RESPONSE_CODES.OK, 'ok', {
    locale: effectiveLocale,
    supportedLocales: [...SUPPORTED_PROMPT_LOCALES],
    templateFile: normalizedGlobal.templateFile,
    resolvedTemplateFile,
    overrideTemplateFile: normalizedOverride?.templateFile ?? null,
    resolvedOverrideTemplateFile,
    overrides: { ...normalizedGlobal.templates },
    templates,
    sources,
  });
}
