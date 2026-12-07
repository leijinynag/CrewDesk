import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { AdapterType, EngineModelOption } from '@crewdesk/shared';

const MAX_MODELS = 40;
const DISCOVERY_TIMEOUT_MS = 5000;

function runCommand(command: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { encoding: 'utf8', timeout: DISCOVERY_TIMEOUT_MS, windowsHide: true },
      (error, stdout) => {
        if (error !== null || typeof stdout !== 'string') {
          resolve(null);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function dedupeModels(options: EngineModelOption[]): EngineModelOption[] {
  const seen = new Set<string>();
  const result: EngineModelOption[] = [];
  for (const item of options) {
    const id = item.id.trim();
    const label = item.label.trim() || id;
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    result.push({ id, label });
    if (result.length >= MAX_MODELS) break;
  }
  return result;
}

/** 解析 `pi --list-models` 输出表格，返回 `provider/model` 选项。 */
export function parsePiModelsOutput(stdout: string): EngineModelOption[] {
  const lines = stdout.split(/\r?\n/);
  const items: EngineModelOption[] = [];
  let inTable = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;

    if (/^provider\s+model\b/i.test(trimmed)) {
      inTable = true;
      continue;
    }

    if (!inTable) continue;
    if (trimmed.startsWith('Warning:') || trimmed.startsWith('---')) continue;

    const cols = trimmed.split(/\s+/);
    const provider = cols[0];
    const model = cols[1];
    if (provider === undefined || model === undefined || provider.includes(':')) continue;

    items.push({
      id: `${provider}/${model}`,
      label: `${model} · ${provider}`,
    });
  }

  return dedupeModels(items);
}

/** 解析 `agy models` 输出（`<id>\t<displayName>`）。 */
export function parseAgyModelsOutput(stdout: string): EngineModelOption[] {
  const items: EngineModelOption[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.startsWith('Fetching')) continue;

    const tabParts = trimmed.split('\t');
    const parts = tabParts.length >= 2 ? tabParts : trimmed.split(/\s{2,}/);
    const id = parts[0]?.trim() ?? '';
    const label = parts[1]?.trim() || id;
    if (id.length === 0 || id.includes(' ')) continue;
    items.push({ id, label });
  }
  return dedupeModels(items);
}

/** 从 `~/.codex/config.toml`、`model_catalog_json` 或 `models_cache.json` 读取 Codex 模型目录。 */
export function discoverCodexModels(homeDir: string = os.homedir()): EngineModelOption[] {
  const codexDir = path.join(homeDir, '.codex');
  const configPath = path.join(codexDir, 'config.toml');
  const items: EngineModelOption[] = [];

  let catalogPath = path.join(codexDir, 'models_cache.json');
  if (fs.existsSync(configPath)) {
    try {
      const toml = fs.readFileSync(configPath, 'utf8');
      const modelMatch = /^\s*model\s*=\s*"([^"]+)"/m.exec(toml);
      if (modelMatch?.[1]) {
        items.push({ id: modelMatch[1], label: modelMatch[1] });
      }
      const catalogMatch = /^\s*model_catalog_json\s*=\s*"([^"]+)"/m.exec(toml);
      if (catalogMatch?.[1]) {
        catalogPath = catalogMatch[1];
      }
    } catch {
      // ignore read errors
    }
  }

  if (fs.existsSync(catalogPath)) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
      const modelsRaw =
        typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { models?: unknown }).models)
          ? (parsed as { models: unknown[] }).models
          : Array.isArray(parsed)
            ? parsed
            : [];

      for (const entry of modelsRaw) {
        if (typeof entry !== 'object' || entry === null) continue;
        const rec = entry as Record<string, unknown>;
        if (rec.visibility === 'hide') continue;
        const slug = typeof rec.slug === 'string' ? rec.slug : typeof rec.id === 'string' ? rec.id : undefined;
        if (!slug) continue;
        const displayName = typeof rec.display_name === 'string' && rec.display_name.trim().length > 0
          ? rec.display_name.trim()
          : slug;
        items.push({ id: slug, label: displayName });
      }
    } catch {
      // ignore malformed catalog
    }
  }

  return dedupeModels(items);
}

/** 从 `~/.claude/settings.json` 读取 `modelPicker.options` 及内建别名。 */
export function discoverClaudeModels(homeDir: string = os.homedir()): EngineModelOption[] {
  const settingsPath = path.join(homeDir, '.claude', 'settings.json');
  const items: EngineModelOption[] = [];

  if (fs.existsSync(settingsPath)) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      if (typeof parsed === 'object' && parsed !== null) {
        const rec = parsed as Record<string, unknown>;
        if (typeof rec.model === 'string' && rec.model.trim().length > 0) {
          items.push({ id: rec.model.trim(), label: rec.model.trim() });
        }
        const env = typeof rec.env === 'object' && rec.env !== null ? (rec.env as Record<string, unknown>) : undefined;
        if (env && typeof env.ANTHROPIC_MODEL === 'string' && env.ANTHROPIC_MODEL.trim().length > 0) {
          items.push({ id: env.ANTHROPIC_MODEL.trim(), label: env.ANTHROPIC_MODEL.trim() });
        }
        const picker =
          typeof rec.modelPicker === 'object' && rec.modelPicker !== null
            ? (rec.modelPicker as Record<string, unknown>)
            : undefined;
        if (picker && Array.isArray(picker.options)) {
          for (const opt of picker.options) {
            if (typeof opt !== 'object' || opt === null) continue;
            const o = opt as Record<string, unknown>;
            const id = typeof o.model === 'string' ? o.model.trim() : '';
            const label = typeof o.label === 'string' && o.label.trim().length > 0 ? o.label.trim() : id;
            if (id.length > 0) {
              items.push({ id, label });
            }
          }
        }
      }
    } catch {
      // ignore malformed settings
    }
  }

  // 补充 Claude Code 通用内建别名兜底
  items.push(
    { id: 'sonnet', label: 'Sonnet (别名)' },
    { id: 'opus', label: 'Opus (别名)' },
    { id: 'haiku', label: 'Haiku (别名)' },
  );

  return dedupeModels(items);
}

/** 探测指定引擎在本机可用的模型选项，失败或不支持时安全返回空数组。 */
export async function discoverEngineModels(
  adapterType: AdapterType,
  binaryPath: string,
): Promise<EngineModelOption[]> {
  switch (adapterType) {
    case 'pi': {
      const out = await runCommand(binaryPath || 'pi', ['--list-models']);
      return out === null ? [] : parsePiModelsOutput(out);
    }
    case 'agy': {
      const out = await runCommand(binaryPath || 'agy', ['models']);
      return out === null ? [] : parseAgyModelsOutput(out);
    }
    case 'codex':
      return discoverCodexModels();
    case 'claude':
      return discoverClaudeModels();
    case 'custom':
      return [];
  }
}
