/**
 * 配置加载、校验与配置指纹计算。
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { MbvecConfig } from './types.ts';

/** 默认配置。includeExts 覆盖常见文档、代码与配置扩展名。 */
export const DEFAULT_CONFIG: MbvecConfig = {
  ollamaUrl: 'http://127.0.0.1:11434',
  model: 'qwen3-embedding:0.6b',
  dimension: 1024,
  batchSize: 16,
  timeoutMs: 120_000,
  maxFileBytes: 1024 * 1024,
  maxChunkChars: 800,
  chunkOverlap: 80,
  includeExts: [
    '.md',
    '.mdx',
    '.txt',
    '.rst',
    '.ts',
    '.tsx',
    '.mts',
    '.cts',
    '.js',
    '.jsx',
    '.mjs',
    '.cjs',
    '.json',
    '.jsonc',
    '.yaml',
    '.yml',
    '.toml',
    '.xml',
    '.ini',
    '.cfg',
    '.conf',
    '.properties',
    '.css',
    '.scss',
    '.less',
    '.html',
    '.htm',
    '.vue',
    '.svelte',
    '.py',
    '.go',
    '.rs',
    '.java',
    '.kt',
    '.kts',
    '.scala',
    '.swift',
    '.c',
    '.cc',
    '.cpp',
    '.cxx',
    '.h',
    '.hh',
    '.hpp',
    '.cs',
    '.rb',
    '.php',
    '.lua',
    '.r',
    '.dart',
    '.sh',
    '.bash',
    '.zsh',
    '.fish',
    '.ps1',
    '.sql',
    '.graphql',
    '.gql',
    '.proto',
    '.gradle',
  ],
};

/** 返回默认配置的深拷贝，避免调用方修改常量。 */
export function getDefaultConfig(): MbvecConfig {
  return { ...DEFAULT_CONFIG, includeExts: [...DEFAULT_CONFIG.includeExts] };
}

/** 配置文件路径。 */
export function configPath(vecDir: string): string {
  return path.join(vecDir, 'config.json');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requirePositiveInt(value: unknown, name: string, min = 1): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw new Error(`配置项 ${name} 必须是大于等于 ${min} 的整数`);
  }
  return value;
}

function normalizeIncludeExts(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error('配置项 includeExts 必须是字符串数组');
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of value) {
    let ext = raw.trim().toLowerCase();
    if (!ext) continue;
    if (!ext.startsWith('.')) ext = `.${ext}`;
    if (!seen.has(ext)) {
      seen.add(ext);
      result.push(ext);
    }
  }
  return result;
}

/**
 * 把任意 JSON 值校验并规范化为完整配置。
 * 缺失字段使用默认值；非法字段抛出带中文说明的错误。
 */
export function normalizeConfig(raw: unknown): MbvecConfig {
  if (!isPlainObject(raw)) {
    throw new Error('.vec/config.json 内容必须是一个 JSON 对象');
  }
  const merged: Record<string, unknown> = { ...getDefaultConfig(), ...raw };

  if (typeof merged.ollamaUrl !== 'string' || merged.ollamaUrl.trim() === '') {
    throw new Error('配置项 ollamaUrl 必须是非空字符串');
  }
  const ollamaUrl = merged.ollamaUrl.trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(ollamaUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('protocol');
    }
  } catch {
    throw new Error(`配置项 ollamaUrl 不是合法的 http(s) 地址：${String(merged.ollamaUrl)}`);
  }

  if (typeof merged.model !== 'string' || merged.model.trim() === '') {
    throw new Error('配置项 model 必须是非空字符串');
  }
  const model = merged.model.trim();

  const dimension = requirePositiveInt(merged.dimension, 'dimension');
  if (dimension > 65536) {
    throw new Error('配置项 dimension 过大（上限 65536）');
  }
  const batchSize = requirePositiveInt(merged.batchSize, 'batchSize');
  const timeoutMs = requirePositiveInt(merged.timeoutMs, 'timeoutMs');
  const maxFileBytes = requirePositiveInt(merged.maxFileBytes, 'maxFileBytes');
  const maxChunkChars = requirePositiveInt(merged.maxChunkChars, 'maxChunkChars');
  const chunkOverlap = requirePositiveInt(merged.chunkOverlap, 'chunkOverlap', 0);
  if (chunkOverlap >= maxChunkChars) {
    throw new Error('配置项 chunkOverlap 必须小于 maxChunkChars');
  }
  const includeExts = normalizeIncludeExts(merged.includeExts);

  return {
    ollamaUrl,
    model,
    dimension,
    batchSize,
    timeoutMs,
    maxFileBytes,
    maxChunkChars,
    chunkOverlap,
    includeExts,
  };
}

/** 读取并校验 `.vec/config.json`。 */
export function loadConfig(vecDir: string): MbvecConfig {
  const file = configPath(vecDir);
  if (!existsSync(file)) {
    throw new Error(`找不到配置文件 ${file}，请先运行 mbvec init`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`配置文件 ${file} 不是合法 JSON：${message}`);
  }
  try {
    return normalizeConfig(parsed);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`配置文件 ${file} 校验失败：${message}`);
  }
}

/** 将默认配置写入 `.vec/config.json`；已存在时不覆盖。 */
export function writeDefaultConfig(vecDir: string): boolean {
  const file = configPath(vecDir);
  if (existsSync(file)) return false;
  writeFileSync(file, `${JSON.stringify(getDefaultConfig(), null, 2)}\n`, 'utf8');
  return true;
}

/**
 * 计算与分块/扫描行为相关的配置指纹，写入 meta.config_fingerprint。
 * 指纹变化时下一次 index 会重新分块全部文件，但仍按内容哈希复用向量；
 * 仅影响请求方式的 batchSize/timeoutMs 以及模型参数不参与该指纹。
 */
export function computeConfigFingerprint(config: MbvecConfig): string {
  const payload = JSON.stringify({
    maxFileBytes: config.maxFileBytes,
    maxChunkChars: config.maxChunkChars,
    chunkOverlap: config.chunkOverlap,
    includeExts: [...config.includeExts].sort(),
  });
  return createHash('sha256').update(payload).digest('hex');
}
