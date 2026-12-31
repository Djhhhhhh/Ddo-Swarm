#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_ROOT = path.resolve(__dirname, '..');
const DEFAULT_PLUGIN_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'ddo-swarm');
const MAX_DASHBOARD_BYTES = 10 * 1024 * 1024;

/** Exact whitelist of self-contained runtime files to copy (zero node_modules, zero repo deps). */
export const RUNTIME_FILES = Object.freeze([
  'plugin.json',
  'mcp_config.json',
  'README.md',
  'assets/logo.svg',
  'skills/ddo-swarm/SKILL.md',
  'server/data-reader.mjs',
  'server/mcp-server.mjs',
  'dist/dashboard.html',
]);

/**
 * Check if path exists via lstat (also detects dangling symlinks).
 * @param {string} p
 */
function pathExists(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Guard against dangerous target paths like "/", home, plugins root, or sourceRoot/its ancestors.
 * @param {string} targetDir
 * @param {string} [sourceRoot]
 */
function assertSafeTargetDir(targetDir, sourceRoot = SOURCE_ROOT) {
  const resolved = path.resolve(targetDir);
  const resolvedSource = path.resolve(sourceRoot);
  const home = path.resolve(os.homedir());
  const root = path.parse(resolved).root;
  if (
    resolved === root ||
    resolved === home ||
    resolved === path.join(home, '.gemini', 'config', 'plugins') ||
    resolved === resolvedSource ||
    resolvedSource.startsWith(resolved + path.sep)
  ) {
    throw new Error(`refusing unsafe target directory: ${resolved}`);
  }
  if (fs.existsSync(resolved) && fs.existsSync(resolvedSource)) {
    const realTarget = fs.realpathSync(resolved);
    const realSource = fs.realpathSync(resolvedSource);
    if (realTarget === realSource || realSource.startsWith(realTarget + path.sep)) {
      throw new Error(`refusing unsafe target directory (realpath overlap): ${resolved}`);
    }
  }
  return resolved;
}

/**
 * Copy all self-contained runtime files into targetDir.
 * @param {{ targetDir?: string, sourceRoot?: string }} [opts]
 */
export function installAntigravityPlugin(opts = {}) {
  const sourceRoot = path.resolve(opts.sourceRoot ?? SOURCE_ROOT);
  const targetDir = assertSafeTargetDir(opts.targetDir ?? DEFAULT_PLUGIN_DIR, sourceRoot);

  // Verify every required source file before mutating target.
  for (const rel of RUNTIME_FILES) {
    const src = path.join(sourceRoot, rel);
    if (!fs.existsSync(src)) {
      const hint =
        rel === 'dist/dashboard.html'
          ? ' (run `npm --prefix plugins/antigravity/ui install && npm --prefix plugins/antigravity/ui run build` first)'
          : '';
      throw new Error(`missing required plugin asset: ${src}${hint}`);
    }
  }

  const dashboardSize = fs.statSync(path.join(sourceRoot, 'dist/dashboard.html')).size;
  if (dashboardSize === 0 || dashboardSize > MAX_DASHBOARD_BYTES) {
    throw new Error(`invalid dist/dashboard.html size: ${dashboardSize} bytes`);
  }

  // Validate plugin.json and mcp_config.json parse cleanly.
  const manifest = JSON.parse(fs.readFileSync(path.join(sourceRoot, 'plugin.json'), 'utf8'));
  const mcpCfg = JSON.parse(fs.readFileSync(path.join(sourceRoot, 'mcp_config.json'), 'utf8'));
  if (!manifest?.name || !mcpCfg?.mcpServers?.observer) {
    throw new Error('invalid plugin.json or mcp_config.json');
  }

  // Stage into a sibling temporary directory then atomically swap with backup/rollback.
  const parentDir = path.dirname(targetDir);
  fs.mkdirSync(parentDir, { recursive: true });
  const suffix = `${process.pid}-${Date.now()}`;
  const stageDir = path.join(parentDir, `.${path.basename(targetDir)}.stage-${suffix}`);
  const backupDir = path.join(parentDir, `.${path.basename(targetDir)}.backup-${suffix}`);
  let movedOldToBackup = false;
  try {
    fs.mkdirSync(stageDir, { recursive: true });
    for (const rel of RUNTIME_FILES) {
      const src = path.join(sourceRoot, rel);
      const dst = path.join(stageDir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      if (rel === 'server/mcp-server.mjs') {
        fs.chmodSync(dst, 0o755);
      }
    }

    if (pathExists(targetDir)) {
      fs.renameSync(targetDir, backupDir);
      movedOldToBackup = true;
    }
    fs.renameSync(stageDir, targetDir);
    if (movedOldToBackup && pathExists(backupDir)) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
  } catch (err) {
    if (movedOldToBackup && !pathExists(targetDir) && pathExists(backupDir)) {
      try {
        fs.renameSync(backupDir, targetDir);
      } catch {
        // Ignore rollback failure.
      }
    }
    try {
      if (pathExists(stageDir)) fs.rmSync(stageDir, { recursive: true, force: true });
    } catch {
      // Ignore staging cleanup failure.
    }
    throw err;
  }

  return {
    installed: true,
    pluginName: manifest.name,
    pluginDirName: path.basename(targetDir),
    version: manifest.version ?? null,
    targetDir,
    files: [...RUNTIME_FILES],
    dashboardBytes: dashboardSize,
    customizationLink: `[${manifest.displayName ?? manifest.name}](customization://${path.basename(targetDir)})`,
  };
}

/**
 * Inspect installation status of targetDir.
 * @param {{ targetDir?: string }} [opts]
 */
export function getInstallStatus(opts = {}) {
  const targetDir = assertSafeTargetDir(opts.targetDir ?? DEFAULT_PLUGIN_DIR);
  if (!fs.existsSync(targetDir)) {
    return { installed: false, targetDir, missingFiles: [...RUNTIME_FILES] };
  }
  const missingFiles = RUNTIME_FILES.filter((rel) => !fs.existsSync(path.join(targetDir, rel)));
  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(targetDir, 'plugin.json'), 'utf8'));
  } catch {
    manifest = null;
  }
  return {
    installed: missingFiles.length === 0 && Boolean(manifest?.name),
    targetDir,
    pluginName: manifest?.name ?? null,
    version: manifest?.version ?? null,
    missingFiles,
    hasNodeModules: fs.existsSync(path.join(targetDir, 'node_modules')),
    customizationLink: `[${manifest?.displayName ?? 'Ddo-Swarm'}](customization://${path.basename(targetDir)})`,
  };
}

/**
 * Uninstall standalone plugin directory cleanly.
 * @param {{ targetDir?: string }} [opts]
 */
export function uninstallAntigravityPlugin(opts = {}) {
  const targetDir = assertSafeTargetDir(opts.targetDir ?? DEFAULT_PLUGIN_DIR, SOURCE_ROOT);
  const existed = pathExists(targetDir);
  if (existed) {
    fs.rmSync(targetDir, { recursive: true, force: true });
  }
  return { uninstalled: true, existed, targetDir };
}

function parseCliArgs(argv) {
  const flags = { status: false, uninstall: false, json: false, target: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--status') flags.status = true;
    else if (tok === '--uninstall') flags.uninstall = true;
    else if (tok === '--json') flags.json = true;
    else if (tok === '--help' || tok === '-h') flags.help = true;
    else if (tok === '--target') {
      if (i + 1 >= argv.length) throw new Error('missing value for --target');
      flags.target = argv[++i];
    } else {
      throw new Error(`unknown argument: ${tok}`);
    }
  }
  return flags;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const flags = parseCliArgs(process.argv.slice(2));
    if (flags.help) {
      console.log(`Usage: node plugins/antigravity/scripts/install.mjs [--status | --uninstall] [--target <dir>] [--json]`);
      process.exit(0);
    }
    const targetDir = flags.target ?? DEFAULT_PLUGIN_DIR;
    let out;
    if (flags.status) {
      out = getInstallStatus({ targetDir });
    } else if (flags.uninstall) {
      out = uninstallAntigravityPlugin({ targetDir });
    } else {
      out = installAntigravityPlugin({ targetDir });
    }

    if (flags.json) {
      console.log(JSON.stringify(out, null, 2));
    } else if (flags.status) {
      console.log(
        out.installed
          ? `Installed: ${out.targetDir} (name=${out.pluginName}, version=${out.version}, node_modules=${out.hasNodeModules})`
          : `Not installed cleanly at ${out.targetDir} (missing: ${out.missingFiles.join(', ')})`
      );
    } else if (flags.uninstall) {
      console.log(out.existed ? `Removed ${out.targetDir}` : `Nothing to remove at ${out.targetDir}`);
    } else {
      console.log(`Installed Ddo-Swarm Antigravity plugin (standalone copy):`);
      console.log(`  Target: ${out.targetDir}`);
      console.log(`  Files:  ${out.files.length} files (dashboard.html: ${out.dashboardBytes} bytes, zero node_modules)`);
      console.log(`  Manage: ${out.customizationLink}`);
    }
  } catch (err) {
    console.error(`[install] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
