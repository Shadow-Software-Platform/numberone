import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveStoredBridgeAuth } from '../bridge/credentials.js';
import { normalizeBridgeUrl, slugifyBridgeSlug } from '../core/tenant.js';
import {
  atomicWriteFileSync,
  ensureDir,
  isWritablePathConfinedToRoot,
  readTextFileSafe
} from '../utils/fs-helpers.js';

export const HERMES_PLUGIN_ID = 'numberone';

/**
 * Deterministic allowlist of source files packaged into `~/.hermes/plugins/numberone/`.
 * Keeps installed directories clean of caches, bytecode, and unrelated host files.
 */
export const HERMES_PLUGIN_FILES = [
  'plugin.yaml',
  'README.md',
  '__init__.py',
  'config.py',
  'redaction.py',
  'bridge_client.py',
  'local_n1.py',
  'emitter.py',
  'tools.py',
  'hooks.py',
  'commands.py',
  'skills/numberone/SKILL.md'
] as const;

export interface HermesPluginInstallOptions {
  hermesHome?: string;
  targetDir?: string;
  sourceDir?: string;
  bridgeUrl?: string;
  harnessName?: string;
  agentName?: string;
  tenantSlug?: string;
  groupSlug?: string;
  repoSlug?: string;
  repoId?: string;
  allowPrivateHosts?: boolean;
  autoStream?: boolean;
  autoProvision?: boolean;
  localWriteMode?: boolean;
  enableInConfig?: boolean;
  profileDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface HermesPluginInstallResult {
  ok: boolean;
  pluginId: string;
  version: string;
  sourceDir: string;
  targetDir: string;
  hermesHome: string;
  installedFiles: string[];
  configUpdated: boolean;
  configPath: string;
  enabledInConfig: boolean;
  configuredBridgeUrl: string | null;
  nextCommand: string;
}

export interface HermesPluginStatusResult {
  pluginId: string;
  installed: boolean;
  version: string | null;
  hermesHome: string;
  targetDir: string;
  configPath: string;
  enabledInConfig: boolean;
  missingFiles: string[];
  bridgeAuthReady: boolean;
  bridgeUrl: string | null;
  authSource: string;
}

export function resolveHermesHome(
  overrideDir?: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const explicit = overrideDir?.trim() || env.HERMES_HOME?.trim();
  if (explicit) {
    return path.resolve(explicit);
  }
  return path.join(os.homedir(), '.hermes');
}

export function resolveHermesPluginSourceDir(overrideDir?: string): string {
  if (overrideDir?.trim()) {
    const resolved = path.resolve(overrideDir.trim());
    const manifest = path.join(resolved, 'plugin.yaml');
    if (!fs.existsSync(manifest)) {
      throw new Error(`Hermes plugin source directory missing plugin.yaml: ${resolved}`);
    }
    return resolved;
  }

  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(thisDir, '../../integrations/hermes-plugin'),
    path.resolve(thisDir, '../../../integrations/hermes-plugin')
  ];
  for (const candidate of candidates) {
    try {
      const st = fs.lstatSync(path.join(candidate, 'plugin.yaml'));
      if (st.isFile() && !st.isSymbolicLink()) {
        return candidate;
      }
    } catch {
      // try next candidate
    }
  }
  throw new Error(
    'Unable to locate bundled integrations/hermes-plugin directory in @shadow-software-platform/numberone.'
  );
}

function extractManifestVersion(yamlText: string): string {
  for (const line of yamlText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('version:')) continue;
    const rawVal = trimmed.slice('version:'.length).trim();
    const unquoted =
      (rawVal.startsWith('"') && rawVal.endsWith('"')) ||
      (rawVal.startsWith("'") && rawVal.endsWith("'"))
        ? rawVal.slice(1, -1)
        : rawVal;
    if (unquoted) return unquoted;
  }
  return '1.0.0';
}

function yamlScalar(val: string | boolean): string {
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  return JSON.stringify(val);
}

function findTopLevelSectionRange(
  lines: string[],
  sectionName: string
): { start: number; end: number } | null {
  const headerPrefix = `${sectionName}:`;
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.startsWith(headerPrefix) && (line.length === headerPrefix.length || /^\s/.test(line.slice(headerPrefix.length)))) {
      start = i;
      break;
    }
  }
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim().length === 0 || line.trimStart().startsWith('#')) continue;
    if (!line.startsWith(' ') && !line.startsWith('\t')) {
      end = i;
      break;
    }
  }
  return { start, end };
}

function findChildKeyRange(
  lines: string[],
  parentStart: number,
  parentEnd: number,
  indentSpaces: number,
  keyName: string
): { start: number; end: number } | null {
  const prefix = ' '.repeat(indentSpaces) + `${keyName}:`;
  let start = -1;
  for (let i = parentStart + 1; i < parentEnd; i += 1) {
    const line = lines[i]!;
    if (
      line.startsWith(prefix) &&
      (line.length === prefix.length || /^\s/.test(line.slice(prefix.length)))
    ) {
      start = i;
      break;
    }
  }
  if (start === -1) return null;
  let end = parentEnd;
  for (let i = start + 1; i < parentEnd; i += 1) {
    const line = lines[i]!;
    if (line.trim().length === 0 || line.trimStart().startsWith('#')) continue;
    let leading = 0;
    while (leading < line.length && line[leading] === ' ') leading += 1;
    if (leading <= indentSpaces) {
      end = i;
      break;
    }
  }
  return { start, end };
}

/**
 * Checks whether `numberone` is listed under `plugins.enabled` in a Hermes `config.yaml`.
 */
export function isHermesPluginEnabledInYaml(yamlText: string | null): boolean {
  if (!yamlText) return false;
  const lines = yamlText.split(/\r?\n/);
  const pluginsRange = findTopLevelSectionRange(lines, 'plugins');
  if (!pluginsRange) return false;
  const enabledRange = findChildKeyRange(lines, pluginsRange.start, pluginsRange.end, 2, 'enabled');
  if (!enabledRange) return false;
  const header = lines[enabledRange.start]!.trim();
  const inlineIdx = header.indexOf('[');
  if (inlineIdx !== -1 && header.endsWith(']')) {
    const items = header
      .slice(inlineIdx + 1, -1)
      .split(',')
      .map((s) => s.trim().replace(/^["']|["']$/g, ''));
    return items.includes(HERMES_PLUGIN_ID);
  }
  for (let i = enabledRange.start + 1; i < enabledRange.end; i += 1) {
    const t = lines[i]!.trim();
    if (t.startsWith('- ')) {
      const val = t.slice(2).trim().replace(/^["']|["']$/g, '');
      if (val === HERMES_PLUGIN_ID) return true;
    }
  }
  return false;
}

/**
 * Non-destructively updates `~/.hermes/config.yaml` to enable `numberone` under `plugins.enabled`
 * and upsert non-secret settings under `plugins.entries.numberone.settings`.
 * Preserves all unrelated top-level sections and sibling plugin entries byte-for-byte.
 */
export function upsertHermesConfigYaml(
  existingYaml: string | null,
  options: {
    enable?: boolean;
    settings?: Record<string, string | boolean>;
  }
): string {
  const settingsEntries = Object.entries(options.settings ?? {});
  const shouldEnable = options.enable === true;
  if (!shouldEnable && settingsEntries.length === 0) {
    return existingYaml ?? '';
  }

  const normalizedExisting = existingYaml ? existingYaml.replace(/\r\n/g, '\n') : '';
  const lines = normalizedExisting.trim().length > 0 ? normalizedExisting.split('\n') : [];
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const buildSettingsBlock = (): string[] => [
    `    ${HERMES_PLUGIN_ID}:`,
    '      settings:',
    ...settingsEntries.map(([k, v]) => `        ${k}: ${yamlScalar(v)}`)
  ];

  let pluginsRange = findTopLevelSectionRange(lines, 'plugins');
  if (!pluginsRange) {
    if (lines.length > 0) lines.push('');
    lines.push('plugins:');
    if (shouldEnable) {
      lines.push('  enabled:');
      lines.push(`    - ${HERMES_PLUGIN_ID}`);
    }
    if (settingsEntries.length > 0) {
      lines.push('  entries:');
      lines.push(...buildSettingsBlock());
    }
    return lines.join('\n') + '\n';
  }

  // Handle inline empty `plugins: {}`
  if (lines[pluginsRange.start]!.trim() === 'plugins: {}') {
    lines[pluginsRange.start] = 'plugins:';
  }

  // 1. Update `plugins.enabled`
  if (shouldEnable) {
    const enabledRange = findChildKeyRange(lines, pluginsRange.start, pluginsRange.end, 2, 'enabled');
    if (!enabledRange) {
      lines.splice(pluginsRange.start + 1, 0, '  enabled:', `    - ${HERMES_PLUGIN_ID}`);
    } else {
      const header = lines[enabledRange.start]!.trim();
      if (header === 'enabled: []') {
        lines.splice(enabledRange.start, 1, '  enabled:', `    - ${HERMES_PLUGIN_ID}`);
      } else if (header.includes('[') && header.endsWith(']')) {
        const idx = header.indexOf('[');
        const existingItems = header
          .slice(idx + 1, -1)
          .split(',')
          .map((s) => s.trim().replace(/^["']|["']$/g, ''))
          .filter(Boolean);
        if (!existingItems.includes(HERMES_PLUGIN_ID)) {
          existingItems.push(HERMES_PLUGIN_ID);
          lines.splice(
            enabledRange.start,
            1,
            '  enabled:',
            ...existingItems.map((item) => `    - ${item}`)
          );
        }
      } else if (!isHermesPluginEnabledInYaml(lines.join('\n'))) {
        lines.splice(enabledRange.end, 0, `    - ${HERMES_PLUGIN_ID}`);
      }
    }
    pluginsRange = findTopLevelSectionRange(lines, 'plugins')!;
  }

  // 2. Update `plugins.entries.numberone.settings`
  if (settingsEntries.length > 0) {
    const entriesRange = findChildKeyRange(lines, pluginsRange.start, pluginsRange.end, 2, 'entries');
    if (!entriesRange) {
      lines.splice(pluginsRange.end, 0, '  entries:', ...buildSettingsBlock());
    } else {
      if (lines[entriesRange.start]!.trim() === 'entries: {}') {
        lines[entriesRange.start] = '  entries:';
      }
      const ownRange = findChildKeyRange(
        lines,
        entriesRange.start,
        entriesRange.end,
        4,
        HERMES_PLUGIN_ID
      );
      if (!ownRange) {
        lines.splice(entriesRange.end, 0, ...buildSettingsBlock());
      } else {
        const settingsRange = findChildKeyRange(
          lines,
          ownRange.start,
          ownRange.end,
          6,
          'settings'
        );
        if (!settingsRange) {
          lines.splice(
            ownRange.end,
            0,
            '      settings:',
            ...settingsEntries.map(([k, v]) => `        ${k}: ${yamlScalar(v)}`)
          );
        } else {
          // Merge individual keys inside `settings:` while preserving existing user keys
          const mergedMap = new Map<string, string>();
          for (let i = settingsRange.start + 1; i < settingsRange.end; i += 1) {
            const rawLine = lines[i]!;
            const trimmed = rawLine.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;
            const colonIdx = trimmed.indexOf(':');
            if (colonIdx > 0) {
              const k = trimmed.slice(0, colonIdx).trim();
              const v = trimmed.slice(colonIdx + 1).trim();
              if (k) mergedMap.set(k, v);
            }
          }
          for (const [k, v] of settingsEntries) {
            mergedMap.set(k, yamlScalar(v));
          }
          const replacement = [
            '      settings:',
            ...Array.from(mergedMap.entries()).map(([k, v]) => `        ${k}: ${v}`)
          ];
          lines.splice(
            settingsRange.start,
            settingsRange.end - settingsRange.start,
            ...replacement
          );
        }
      }
    }
  }

  return lines.join('\n') + '\n';
}

/**
 * Installs the bundled Number One Hermes Agent plugin into `<hermesHome>/plugins/numberone/`
 * and optionally enables and configures non-secret Bridge settings in `<hermesHome>/config.yaml`.
 */
export function installHermesPlugin(
  options: HermesPluginInstallOptions = {}
): HermesPluginInstallResult {
  const env = options.env ?? process.env;
  const sourceDir = resolveHermesPluginSourceDir(options.sourceDir);
  const hermesHome = resolveHermesHome(options.hermesHome, env);
  const targetDir = options.targetDir?.trim()
    ? path.resolve(options.targetDir.trim())
    : path.join(hermesHome, 'plugins', HERMES_PLUGIN_ID);

  ensureDir(targetDir, 0o700);
  const installedFiles: string[] = [];
  let version = '1.0.0';

  for (const relPath of HERMES_PLUGIN_FILES) {
    const srcPath = path.join(sourceDir, relPath);
    const dstPath = path.join(targetDir, relPath);
    if (!isWritablePathConfinedToRoot(targetDir, dstPath)) {
      throw new Error(`Refusing to write Hermes plugin file outside target directory: ${dstPath}`);
    }
    const content = readTextFileSafe(srcPath, 512_000, sourceDir);
    if (content === null) {
      throw new Error(`Missing or unreadable bundled Hermes plugin file: ${srcPath}`);
    }
    if (relPath === 'plugin.yaml') {
      version = extractManifestVersion(content);
    }
    ensureDir(path.dirname(dstPath), 0o700);
    atomicWriteFileSync(dstPath, content, 0o600);
    installedFiles.push(relPath);
  }

  const storedAuth = resolveStoredBridgeAuth({
    bridgeUrl: options.bridgeUrl,
    allowPrivateHosts: options.allowPrivateHosts,
    profileDir: options.profileDir,
    env
  });
  const normalizedUrl =
    normalizeBridgeUrl(options.bridgeUrl) ??
    normalizeBridgeUrl(storedAuth.bridgeUrl) ??
    null;

  const pluginSettings: Record<string, string | boolean> = {};
  if (normalizedUrl) {
    pluginSettings.bridge_url = normalizedUrl;
  }
  if (options.harnessName?.trim()) {
    pluginSettings.harness_name = slugifyBridgeSlug(options.harnessName.trim(), 'hermes');
  } else {
    pluginSettings.harness_name = 'hermes';
  }
  if (options.agentName?.trim()) {
    pluginSettings.agent_name = options.agentName.trim().slice(0, 120);
  }
  if (options.tenantSlug?.trim()) {
    pluginSettings.tenant_slug = slugifyBridgeSlug(options.tenantSlug.trim(), 'shadow-software-platform');
  }
  if (options.groupSlug?.trim()) {
    pluginSettings.group_slug = slugifyBridgeSlug(options.groupSlug.trim(), 'agents');
  }
  if (options.repoSlug?.trim()) {
    pluginSettings.repo_slug = slugifyBridgeSlug(options.repoSlug.trim(), 'hermes-agent');
  }
  if (options.repoId?.trim()) {
    pluginSettings.repo_id = options.repoId.trim().slice(0, 128);
  }
  if (options.allowPrivateHosts !== undefined) {
    pluginSettings.allow_private_hosts = options.allowPrivateHosts;
  } else if (storedAuth.allowPrivateHosts) {
    pluginSettings.allow_private_hosts = true;
  }
  if (options.autoStream !== undefined) {
    pluginSettings.auto_stream = options.autoStream;
  }
  if (options.autoProvision !== undefined) {
    pluginSettings.auto_provision = options.autoProvision;
  }
  if (options.localWriteMode !== undefined) {
    pluginSettings.local_write_mode = options.localWriteMode;
  }

  const configPath = path.join(hermesHome, 'config.yaml');
  let configUpdated = false;
  let enabledInConfig = false;

  const existingConfig = readTextFileSafe(configPath, 512_000, hermesHome);
  enabledInConfig = isHermesPluginEnabledInYaml(existingConfig);

  const shouldWriteConfig =
    options.enableInConfig === true ||
    Boolean(
      options.bridgeUrl ||
        options.tenantSlug ||
        options.groupSlug ||
        options.repoSlug ||
        options.repoId ||
        options.allowPrivateHosts !== undefined ||
        options.autoStream !== undefined ||
        options.autoProvision !== undefined ||
        options.localWriteMode !== undefined
    );

  if (shouldWriteConfig) {
    if (!isWritablePathConfinedToRoot(hermesHome, configPath)) {
      throw new Error(`Refusing to write Hermes config through symlink or outside HERMES_HOME: ${configPath}`);
    }
    ensureDir(hermesHome, 0o700);
    const updated = upsertHermesConfigYaml(existingConfig, {
      enable: options.enableInConfig === true,
      settings: pluginSettings
    });
    if (updated !== (existingConfig ?? '')) {
      atomicWriteFileSync(configPath, updated, 0o600);
      configUpdated = true;
    }
    enabledInConfig = isHermesPluginEnabledInYaml(updated);
  }

  return {
    ok: true,
    pluginId: HERMES_PLUGIN_ID,
    version,
    sourceDir,
    targetDir,
    hermesHome,
    installedFiles,
    configUpdated,
    configPath,
    enabledInConfig,
    configuredBridgeUrl: normalizedUrl,
    nextCommand: enabledInConfig
      ? 'hermes numberone status --json'
      : `hermes plugins enable ${HERMES_PLUGIN_ID}`
  };
}

export function getHermesPluginStatus(
  options: {
    hermesHome?: string;
    targetDir?: string;
    profileDir?: string;
    env?: NodeJS.ProcessEnv;
  } = {}
): HermesPluginStatusResult {
  const env = options.env ?? process.env;
  const hermesHome = resolveHermesHome(options.hermesHome, env);
  const targetDir = options.targetDir?.trim()
    ? path.resolve(options.targetDir.trim())
    : path.join(hermesHome, 'plugins', HERMES_PLUGIN_ID);
  const configPath = path.join(hermesHome, 'config.yaml');

  const missingFiles: string[] = [];
  let version: string | null = null;
  for (const relPath of HERMES_PLUGIN_FILES) {
    const filePath = path.join(targetDir, relPath);
    const content = readTextFileSafe(filePath, 512_000, targetDir);
    if (content === null) {
      missingFiles.push(relPath);
    } else if (relPath === 'plugin.yaml') {
      version = extractManifestVersion(content);
    }
  }

  const existingConfig = readTextFileSafe(configPath, 512_000, hermesHome);
  const enabledInConfig = isHermesPluginEnabledInYaml(existingConfig);
  const storedAuth = resolveStoredBridgeAuth({ profileDir: options.profileDir, env });

  return {
    pluginId: HERMES_PLUGIN_ID,
    installed: missingFiles.length === 0,
    version,
    hermesHome,
    targetDir,
    configPath,
    enabledInConfig,
    missingFiles,
    bridgeAuthReady: Boolean(storedAuth.bridgeUrl && (storedAuth.token || storedAuth.principal)),
    bridgeUrl: storedAuth.bridgeUrl ?? null,
    authSource: storedAuth.source
  };
}
