import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  discoverClaudeModels,
  discoverCodexModels,
  parseAgyModelsOutput,
  parsePiModelsOutput,
} from '../modelDiscovery.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('modelDiscovery', () => {
  it('parsePiModelsOutput 跳过警告并正确组合 provider/model', () => {
    const sample = [
      'Warning: Extension package "builtin:mcp": something',
      'provider   model              context  max-out  thinking  images',
      'deepseek   deepseek-flash     1M       384K     yes       yes',
      'deepseek   deepseek-v4-pro    1M       384K     yes       no',
      'apinebula  claude-opus-5-5    200K     32.8K    yes       yes',
    ].join('\n');

    expect(parsePiModelsOutput(sample)).toEqual([
      { id: 'deepseek/deepseek-flash', label: 'deepseek-flash · deepseek' },
      { id: 'deepseek/deepseek-v4-pro', label: 'deepseek-v4-pro · deepseek' },
      { id: 'apinebula/claude-opus-5-5', label: 'claude-opus-5-5 · apinebula' },
    ]);
  });

  it('parseAgyModelsOutput 解析制表符分隔的模型列表', () => {
    const sample = [
      'Fetching available models...',
      'gemini-4-neon-high\tGemini 4 Neon (High)',
      'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
    ].join('\n');

    expect(parseAgyModelsOutput(sample)).toEqual([
      { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
    ]);
  });

  it('discoverCodexModels 读取 config.toml 与 catalog JSON 并过滤隐藏项', () => {
    const fakeHome = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-codex-home-'));
    tempDirs.push(fakeHome);
    const codexDir = path.join(fakeHome, '.codex');
    mkdirSync(codexDir, { recursive: true });
    const catalogPath = path.join(codexDir, 'custom-catalog.json');

    writeFileSync(
      path.join(codexDir, 'config.toml'),
      `model = "default-top"\nmodel_catalog_json = ${JSON.stringify(catalogPath)}\n`,
    );
    writeFileSync(
      catalogPath,
      JSON.stringify({
        models: [
          { slug: 'auto/gpt-6.2-astra', display_name: 'GPT-6.2 Astra', visibility: 'list' },
          { slug: 'hidden-x', display_name: 'Hidden', visibility: 'hide' },
        ],
      }),
    );

    expect(discoverCodexModels(fakeHome)).toEqual([
      { id: 'default-top', label: 'default-top' },
      { id: 'auto/gpt-6.2-astra', label: 'GPT-6.2 Astra' },
    ]);
  });

  it('discoverClaudeModels 读取 modelPicker.options 并补充通用别名', () => {
    const fakeHome = mkdtempSync(path.join(os.tmpdir(), 'crewdesk-claude-home-'));
    tempDirs.push(fakeHome);
    const claudeDir = path.join(fakeHome, '.claude');
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify({
        model: 'sonnet',
        modelPicker: {
          options: [{ model: 'claude-2/gpt-6.2-astra', label: 'GPT-6.2 Astra · Claude' }],
        },
      }),
    );

    const list = discoverClaudeModels(fakeHome);
    expect(list.map((m) => m.id)).toEqual(['sonnet', 'claude-2/gpt-6.2-astra', 'opus', 'haiku']);
  });
});
