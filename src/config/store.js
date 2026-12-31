import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_PROMPT_LOCALE,
  DEFAULT_TIMEOUT_MS,
  PROMPT_TEMPLATE_KEY_SET,
  RESPONSE_CODES,
  SCHEMA_VERSION,
  createEnvelope,
} from '../contracts/schemas.js';
import { validateSwarmConfig } from '../contracts/validate.js';
import {
  formatPromptTemplatesList,
  normalizePromptsConfig,
  resolvePromptCatalog,
} from '../prompts/catalog.js';

const PROFILE_NAME_RE = /^[a-zA-Z0-9._-]+$/;

/**
 * Expand a leading `~/` to the current user's home directory.
 * @param {string} targetPath
 * @returns {string}
 */
export function expandHomePath(targetPath) {
  if (targetPath === '~') return os.homedir();
  if (targetPath.startsWith('~/')) {
    return path.join(os.homedir(), targetPath.slice(2));
  }
  return targetPath;
}

/**
 * Resolve the user-level Ddo-Swarm home directory.
 * Respects `DDO_SWARM_HOME` for test/environment isolation.
 * @returns {string}
 */
export function resolveSwarmHome() {
  const override = process.env.DDO_SWARM_HOME;
  if (override && override.trim().length > 0) {
    return path.resolve(expandHomePath(override.trim()));
  }
  return path.join(os.homedir(), '.ddo-swarm');
}

/**
 * Resolve the default user-level config.json path.
 * @returns {string}
 */
export function resolveUserConfigPath() {
  return path.join(resolveSwarmHome(), 'config.json');
}

// TODO: 这个东西后面要改成动态配置的
/**
 * Build the read-only builtin default SwarmConfig without writing to disk.
 * @returns {import('../contracts/schemas.js').SwarmConfig}
 */
export function buildDefaultConfig() {
  return {
    schemaVersion: SCHEMA_VERSION,
    activeProfile: 'agy-helium',
    logDir: path.join(resolveSwarmHome(), 'runs'),
    defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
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
      'agy-neon': {
        kind: 'agy-cli',
        command: null,
        model: 'gemini-4-neon-high',
        timeoutMs: null,
        enabled: true,
        options: {
          effort: 'high',
          mode: 'plan',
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
    prompts: {
      locale: DEFAULT_PROMPT_LOCALE,
      templateFile: null,
      templates: {},
    },
  };
}

/**
 * Normalize optional fields of a validated SwarmConfig.
 * @param {import('../contracts/schemas.js').SwarmConfig} raw
 * @returns {import('../contracts/schemas.js').SwarmConfig}
 */
function normalizeConfig(raw) {
  /** @type {Record<string, import('../contracts/schemas.js').ProfileConfig>} */
  const profiles = {};
  for (const [name, p] of Object.entries(raw.profiles)) {
    profiles[name] = {
      kind: p.kind,
      command: p.command ?? null,
      model: p.model ?? null,
      timeoutMs: p.timeoutMs ?? null,
      enabled: p.enabled ?? true,
      options: p.options ? { ...p.options } : {},
    };
  }
  return {
    schemaVersion: raw.schemaVersion,
    activeProfile: raw.activeProfile,
    logDir: path.resolve(expandHomePath(raw.logDir ?? path.join(resolveSwarmHome(), 'runs'))),
    defaultTimeoutMs: raw.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
    profiles,
    prompts: normalizePromptsConfig(raw.prompts),
  };
}

/**
 * Summarize config into the standard response data payload.
 * @param {import('../contracts/schemas.js').SwarmConfig} config
 * @param {string} configPath
 * @param {'flag' | 'user' | 'builtin-default'} source
 */
export function summarizeConfig(config, configPath, source) {
  const profiles = Object.entries(config.profiles).map(([name, p]) => ({
    name,
    kind: p.kind,
    command: p.command,
    model: p.model,
    timeoutMs: p.timeoutMs,
    enabled: p.enabled,
    isActive: name === config.activeProfile,
    options: p.options,
  }));
  const promptsCfg = normalizePromptsConfig(config.prompts);
  return {
    configPath,
    source,
    logDir: config.logDir,
    defaultTimeoutMs: config.defaultTimeoutMs,
    activeProfile: config.activeProfile,
    profiles,
    prompts: {
      locale: promptsCfg.locale,
      templateFile: promptsCfg.templateFile,
      overrideCount: Object.keys(promptsCfg.templates).length,
    },
  };
}

/**
 * Atomically write a validated SwarmConfig to disk via tmp file + rename.
 * @param {string} configPath
 * @param {import('../contracts/schemas.js').SwarmConfig} config
 * @param {{ knownKinds?: Iterable<string> }} [opts]
 * @returns {import('../contracts/schemas.js').ResponseEnvelope}
 */
export function writeConfigAtomic(configPath, config, opts = {}) {
  const check = validateSwarmConfig(config, { knownKinds: opts.knownKinds });
  if (!check.valid) {
    return createEnvelope(RESPONSE_CODES.INVALID_CONFIG, 'config validation failed', {
      errors: check.errors,
    });
  }

  const dir = path.dirname(configPath);
  const tmpPath = path.join(
    dir,
    `.config.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  );
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, configPath);
    return createEnvelope(RESPONSE_CODES.OK, 'ok', { configPath });
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failures.
    }
    return createEnvelope(RESPONSE_CODES.INTERNAL_ERROR, 'failed to write config file', {
      configPath,
      reason: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Load SwarmConfig following priority: explicit --config > ~/.ddo-swarm/config.json > builtin default.
 * @param {{ configPath?: string | null, logDirOverride?: string | null, timeoutOverride?: number | null, knownKinds?: Iterable<string> }} [opts]
 * @returns {import('../contracts/schemas.js').ResponseEnvelope}
 */
export function loadConfig(opts = {}) {
  const explicitPath = opts.configPath ? path.resolve(expandHomePath(opts.configPath)) : null;
  const userPath = resolveUserConfigPath();
  /** @type {'flag' | 'user' | 'builtin-default'} */
  let source = 'builtin-default';
  let targetPath = userPath;
  /** @type {unknown} */
  let parsed = null;

  if (explicitPath) {
    source = 'flag';
    targetPath = explicitPath;
    if (!fs.existsSync(explicitPath)) {
      return createEnvelope(RESPONSE_CODES.FILE_NOT_FOUND, `config file not found: ${explicitPath}`, {
        path: explicitPath,
      });
    }
  } else if (fs.existsSync(userPath)) {
    source = 'user';
    targetPath = userPath;
  } else {
    parsed = buildDefaultConfig();
  }

  if (parsed === null) {
    try {
      parsed = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
    } catch (err) {
      return createEnvelope(RESPONSE_CODES.INVALID_CONFIG, 'failed to parse config JSON', {
        path: targetPath,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const check = validateSwarmConfig(parsed, { knownKinds: opts.knownKinds });
  if (!check.valid) {
    return createEnvelope(RESPONSE_CODES.INVALID_CONFIG, 'invalid config', {
      path: targetPath,
      errors: check.errors,
    });
  }

  const config = normalizeConfig(/** @type {import('../contracts/schemas.js').SwarmConfig} */ (parsed));
  if (opts.logDirOverride) {
    config.logDir = path.resolve(expandHomePath(opts.logDirOverride));
  }
  if (opts.timeoutOverride !== undefined && opts.timeoutOverride !== null) {
    config.defaultTimeoutMs = opts.timeoutOverride;
  }

  return createEnvelope(RESPONSE_CODES.OK, 'ok', {
    config,
    configPath: targetPath,
    source,
  });
}

/**
 * Initialize user-level config.json.
 * @param {{ force?: boolean, knownKinds?: Iterable<string> }} [opts]
 */
export function initConfig(opts = {}) {
  const userPath = resolveUserConfigPath();
  if (fs.existsSync(userPath) && !opts.force) {
    return createEnvelope(
      RESPONSE_CODES.INVALID_CONFIG,
      `config already exists: ${userPath} (use --force to overwrite)`,
      { configPath: userPath }
    );
  }
  const config = buildDefaultConfig();
  const written = writeConfigAtomic(userPath, config, { knownKinds: opts.knownKinds });
  if (written.code !== RESPONSE_CODES.OK) return written;
  return createEnvelope(RESPONSE_CODES.OK, 'ok', summarizeConfig(config, userPath, 'user'));
}

/**
 * List profiles from active config source.
 * @param {{ configPath?: string | null, knownKinds?: Iterable<string> }} [opts]
 */
export function listProfiles(opts = {}) {
  const loaded = loadConfig(opts);
  if (loaded.code !== RESPONSE_CODES.OK || !loaded.data) return loaded;
  const { config, configPath, source } = /** @type {any} */ (loaded.data);
  return createEnvelope(RESPONSE_CODES.OK, 'ok', summarizeConfig(config, configPath, source));
}

/**
 * Ensure we have a writable user-level config object (bootstrapping from defaults in memory if absent).
 * @param {{ knownKinds?: Iterable<string> }} [opts]
 */
function loadEditableUserConfig(opts = {}) {
  const userPath = resolveUserConfigPath();
  if (!fs.existsSync(userPath)) {
    return createEnvelope(RESPONSE_CODES.OK, 'ok', {
      config: buildDefaultConfig(),
      configPath: userPath,
    });
  }
  const loaded = loadConfig({ knownKinds: opts.knownKinds });
  if (loaded.code !== RESPONSE_CODES.OK || !loaded.data) return loaded;
  const { config } = /** @type {any} */ (loaded.data);
  return createEnvelope(RESPONSE_CODES.OK, 'ok', {
    config,
    configPath: userPath,
  });
}

/**
 * Activate an existing enabled profile in user-level config.json.
 * @param {string} name
 * @param {{ knownKinds?: Iterable<string> }} [opts]
 */
export function useProfile(name, opts = {}) {
  const loaded = loadEditableUserConfig(opts);
  if (loaded.code !== RESPONSE_CODES.OK || !loaded.data) return loaded;
  const { config, configPath } = /** @type {any} */ (loaded.data);
  const target = config.profiles[name];
  if (!target) {
    return createEnvelope(RESPONSE_CODES.PROFILE_OR_DRIVER_NOT_FOUND, `profile not found: ${name}`, {
      profileName: name,
      availableProfiles: Object.keys(config.profiles),
    });
  }
  if (!target.enabled) {
    return createEnvelope(RESPONSE_CODES.INVALID_CONFIG, `cannot activate disabled profile: ${name}`, {
      profileName: name,
    });
  }
  config.activeProfile = name;
  const written = writeConfigAtomic(configPath, config, { knownKinds: opts.knownKinds });
  if (written.code !== RESPONSE_CODES.OK) return written;
  return createEnvelope(RESPONSE_CODES.OK, 'ok', summarizeConfig(config, configPath, 'user'));
}

/**
 * Create or update a profile in user-level config.json.
 * @param {string} name
 * @param {Partial<import('../contracts/schemas.js').ProfileConfig> & { activate?: boolean }} patch
 * @param {{ knownKinds?: Iterable<string> }} [opts]
 */
export function setProfile(name, patch, opts = {}) {
  if (!PROFILE_NAME_RE.test(name)) {
    return createEnvelope(RESPONSE_CODES.INVALID_CONFIG, `invalid profile name: ${name}`, {
      profileName: name,
    });
  }
  const loaded = loadEditableUserConfig(opts);
  if (loaded.code !== RESPONSE_CODES.OK || !loaded.data) return loaded;
  const { config, configPath } = /** @type {any} */ (loaded.data);

  const existing = config.profiles[name];
  const kind = patch.kind ?? existing?.kind;
  if (!kind) {
    return createEnvelope(RESPONSE_CODES.CLI_USAGE_ERROR, `--kind is required when creating profile "${name}"`, {
      profileName: name,
    });
  }

  const nextEnabled = patch.enabled !== undefined ? patch.enabled : (existing?.enabled ?? true);
  if (name === config.activeProfile && !nextEnabled) {
    return createEnvelope(
      RESPONSE_CODES.INVALID_CONFIG,
      `cannot disable active profile "${name}"`,
      { profileName: name }
    );
  }

  const nextOptions = existing?.options && existing.kind === kind ? { ...existing.options } : {};
  if (patch.options) {
    Object.assign(nextOptions, patch.options);
  }

  config.profiles[name] = {
    kind,
    command: patch.command !== undefined ? patch.command : (existing?.command ?? null),
    model: patch.model !== undefined ? patch.model : (existing?.model ?? null),
    timeoutMs: patch.timeoutMs !== undefined ? patch.timeoutMs : (existing?.timeoutMs ?? null),
    enabled: nextEnabled,
    options: nextOptions,
  };

  if (patch.activate) {
    if (!nextEnabled) {
      return createEnvelope(
        RESPONSE_CODES.INVALID_CONFIG,
        `cannot activate disabled profile "${name}"`,
        { profileName: name }
      );
    }
    config.activeProfile = name;
  }

  const written = writeConfigAtomic(configPath, config, { knownKinds: opts.knownKinds });
  if (written.code !== RESPONSE_CODES.OK) return written;
  return createEnvelope(RESPONSE_CODES.OK, 'ok', summarizeConfig(config, configPath, 'user'));
}

/**
 * Remove a non-active profile from user-level config.json.
 * @param {string} name
 * @param {{ knownKinds?: Iterable<string> }} [opts]
 */
export function removeProfile(name, opts = {}) {
  const loaded = loadEditableUserConfig(opts);
  if (loaded.code !== RESPONSE_CODES.OK || !loaded.data) return loaded;
  const { config, configPath } = /** @type {any} */ (loaded.data);
  if (!config.profiles[name]) {
    return createEnvelope(RESPONSE_CODES.PROFILE_OR_DRIVER_NOT_FOUND, `profile not found: ${name}`, {
      profileName: name,
      availableProfiles: Object.keys(config.profiles),
    });
  }
  if (name === config.activeProfile) {
    return createEnvelope(
      RESPONSE_CODES.INVALID_CONFIG,
      `cannot remove active profile "${name}"; switch activeProfile first`,
      { profileName: name }
    );
  }
  delete config.profiles[name];
  const written = writeConfigAtomic(configPath, config, { knownKinds: opts.knownKinds });
  if (written.code !== RESPONSE_CODES.OK) return written;
  return createEnvelope(RESPONSE_CODES.OK, 'ok', summarizeConfig(config, configPath, 'user'));
}

/**
 * Build standard prompt config response payload from a loaded SwarmConfig.
 * @param {import('../contracts/schemas.js').SwarmConfig} config
 * @param {string} configPath
 * @param {'flag' | 'user' | 'builtin-default'} source
 */
function buildPromptConfigEnvelope(config, configPath, source) {
  const baseDir = source === 'builtin-default' ? resolveSwarmHome() : path.dirname(configPath);
  const resolved = resolvePromptCatalog(config.prompts, { configBaseDir: baseDir });
  if (resolved.code !== RESPONSE_CODES.OK || !resolved.data) return resolved;
  const d = /** @type {any} */ (resolved.data);
  return createEnvelope(RESPONSE_CODES.OK, 'ok', {
    configPath,
    source,
    locale: d.locale,
    supportedLocales: d.supportedLocales,
    templateFile: d.templateFile,
    resolvedTemplateFile: d.resolvedTemplateFile,
    overrides: d.overrides,
    templates: formatPromptTemplatesList(d.templates, d.sources),
  });
}

/**
 * Inspect active prompt configuration and resolved templates.
 * @param {{ configPath?: string | null, knownKinds?: Iterable<string> }} [opts]
 */
export function getPromptConfig(opts = {}) {
  const loaded = loadConfig(opts);
  if (loaded.code !== RESPONSE_CODES.OK || !loaded.data) return loaded;
  const { config, configPath, source } = /** @type {any} */ (loaded.data);
  return buildPromptConfigEnvelope(config, configPath, source);
}

/**
 * Update prompt configuration in user-level config.json atomically.
 * @param {{
 *   locale?: string,
 *   templateFile?: string | null,
 *   clearFile?: boolean,
 *   key?: string,
 *   value?: string,
 * }} patch
 * @param {{ knownKinds?: Iterable<string> }} [opts]
 */
export function setPromptConfig(patch, opts = {}) {
  const loaded = loadEditableUserConfig(opts);
  if (loaded.code !== RESPONSE_CODES.OK || !loaded.data) return loaded;
  const { config, configPath } = /** @type {any} */ (loaded.data);

  const nextPrompts = normalizePromptsConfig(config.prompts);
  if (patch.locale !== undefined) {
    nextPrompts.locale = /** @type {any} */ (patch.locale);
  }
  if (patch.clearFile) {
    nextPrompts.templateFile = null;
  } else if (patch.templateFile !== undefined) {
    nextPrompts.templateFile = patch.templateFile;
  }
  if (patch.key !== undefined) {
    if (!PROMPT_TEMPLATE_KEY_SET.has(patch.key)) {
      return createEnvelope(
        RESPONSE_CODES.INVALID_CONFIG,
        `unknown prompt template key: ${patch.key}`,
        { key: patch.key, validKeys: [...PROMPT_TEMPLATE_KEY_SET] }
      );
    }
    nextPrompts.templates[patch.key] = /** @type {string} */ (patch.value);
  }

  config.prompts = nextPrompts;
  const configCheck = validateSwarmConfig(config, { knownKinds: opts.knownKinds });
  if (!configCheck.valid) {
    return createEnvelope(RESPONSE_CODES.INVALID_CONFIG, 'config validation failed', {
      errors: configCheck.errors,
    });
  }

  // Validate external template file upfront before persisting so broken paths/JSON never land in config.json.
  const preview = resolvePromptCatalog(config.prompts, { configBaseDir: path.dirname(configPath) });
  if (preview.code !== RESPONSE_CODES.OK) return preview;

  const written = writeConfigAtomic(configPath, config, { knownKinds: opts.knownKinds });
  if (written.code !== RESPONSE_CODES.OK) return written;
  return buildPromptConfigEnvelope(config, configPath, 'user');
}

/**
 * Remove an inline prompt template override from user-level config.json.
 * @param {string} key
 * @param {{ knownKinds?: Iterable<string> }} [opts]
 */
export function unsetPromptTemplate(key, opts = {}) {
  if (!PROMPT_TEMPLATE_KEY_SET.has(key)) {
    return createEnvelope(
      RESPONSE_CODES.INVALID_CONFIG,
      `unknown prompt template key: ${key}`,
      { key, validKeys: [...PROMPT_TEMPLATE_KEY_SET] }
    );
  }
  const loaded = loadEditableUserConfig(opts);
  if (loaded.code !== RESPONSE_CODES.OK || !loaded.data) return loaded;
  const { config, configPath } = /** @type {any} */ (loaded.data);

  const nextPrompts = normalizePromptsConfig(config.prompts);
  delete nextPrompts.templates[key];
  config.prompts = nextPrompts;

  const written = writeConfigAtomic(configPath, config, { knownKinds: opts.knownKinds });
  if (written.code !== RESPONSE_CODES.OK) return written;
  return buildPromptConfigEnvelope(config, configPath, 'user');
}

/**
 * Reset prompt configuration in user-level config.json back to builtin zh-CN defaults.
 * @param {{ knownKinds?: Iterable<string> }} [opts]
 */
export function resetPromptConfig(opts = {}) {
  const loaded = loadEditableUserConfig(opts);
  if (loaded.code !== RESPONSE_CODES.OK || !loaded.data) return loaded;
  const { config, configPath } = /** @type {any} */ (loaded.data);

  config.prompts = {
    locale: DEFAULT_PROMPT_LOCALE,
    templateFile: null,
    templates: {},
  };

  const written = writeConfigAtomic(configPath, config, { knownKinds: opts.knownKinds });
  if (written.code !== RESPONSE_CODES.OK) return written;
  return buildPromptConfigEnvelope(config, configPath, 'user');
}
