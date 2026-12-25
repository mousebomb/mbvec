/**
 * 配置校验、默认值与配置指纹测试。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  computeConfigFingerprint,
  getDefaultConfig,
  normalizeConfig,
} from '../src/config.ts';

test('normalizeConfig：缺失字段用默认值补齐，扩展名与 URL 规范化', () => {
  const defaults = normalizeConfig({});
  assert.deepEqual(defaults, getDefaultConfig());
  assert.equal(defaults.ollamaUrl, 'http://127.0.0.1:11434');
  assert.equal(defaults.model, 'qwen3-embedding:0.6b');
  assert.equal(defaults.dimension, 1024);
  assert.equal(defaults.batchSize, 16);
  assert.equal(defaults.timeoutMs, 120_000);
  assert.equal(defaults.maxFileBytes, 1024 * 1024);
  assert.equal(defaults.maxChunkChars, 800);
  assert.equal(defaults.chunkOverlap, 80);
  assert.ok(defaults.includeExts.includes('.md'));
  assert.ok(defaults.includeExts.includes('.ts'));

  const custom = normalizeConfig({
    ollamaUrl: 'http://127.0.0.1:11434///',
    model: '  custom-model  ',
    dimension: 384,
    includeExts: ['MD', '.Ts', 'md', ' .ts ', 'py'],
  });
  assert.equal(custom.ollamaUrl, 'http://127.0.0.1:11434');
  assert.equal(custom.model, 'custom-model');
  assert.equal(custom.dimension, 384);
  assert.deepEqual(custom.includeExts, ['.md', '.ts', '.py']);
  // 未覆盖的字段保持默认
  assert.equal(custom.batchSize, defaults.batchSize);
  assert.equal(custom.maxChunkChars, defaults.maxChunkChars);
});

test('normalizeConfig：非法配置抛出明确中文错误', () => {
  assert.throws(() => normalizeConfig(null), /JSON 对象/);
  assert.throws(() => normalizeConfig([]), /JSON 对象/);
  assert.throws(() => normalizeConfig({ ollamaUrl: 'not-a-url' }), /ollamaUrl.*不是合法/);
  assert.throws(() => normalizeConfig({ ollamaUrl: 'ftp://127.0.0.1:11434' }), /ollamaUrl.*不是合法/);
  assert.throws(() => normalizeConfig({ model: '   ' }), /model 必须是非空字符串/);
  assert.throws(() => normalizeConfig({ dimension: 0 }), /dimension.*整数/);
  assert.throws(() => normalizeConfig({ dimension: 1.5 }), /dimension.*整数/);
  assert.throws(() => normalizeConfig({ batchSize: 0 }), /batchSize.*整数/);
  assert.throws(() => normalizeConfig({ maxChunkChars: 50, chunkOverlap: 50 }), /chunkOverlap 必须小于 maxChunkChars/);
  assert.throws(() => normalizeConfig({ chunkOverlap: -1 }), /chunkOverlap.*整数/);
  assert.throws(() => normalizeConfig({ includeExts: 'md' }), /includeExts 必须是字符串数组/);
  assert.throws(() => normalizeConfig({ includeExts: ['md', 3] }), /includeExts 必须是字符串数组/);
});

test('computeConfigFingerprint：仅反映分块/扫描参数，顺序无关', () => {
  const base = getDefaultConfig();
  const fingerprint = computeConfigFingerprint(base);

  // 扩展名顺序不同但集合相同 -> 指纹一致
  const reordered = { ...base, includeExts: [...base.includeExts].reverse() };
  assert.equal(computeConfigFingerprint(reordered), fingerprint);

  // 请求参数与模型信息不属于分块指纹
  assert.equal(computeConfigFingerprint({ ...base, batchSize: 99, timeoutMs: 1, ollamaUrl: 'http://x:1', model: 'm' }), fingerprint);

  // 分块/扫描参数变化 -> 指纹变化
  assert.notEqual(computeConfigFingerprint({ ...base, maxChunkChars: base.maxChunkChars + 1 }), fingerprint);
  assert.notEqual(computeConfigFingerprint({ ...base, chunkOverlap: base.chunkOverlap + 1 }), fingerprint);
  assert.notEqual(computeConfigFingerprint({ ...base, maxFileBytes: base.maxFileBytes + 1 }), fingerprint);
  assert.notEqual(computeConfigFingerprint({ ...base, includeExts: [...base.includeExts, '.log'] }), fingerprint);
  assert.match(fingerprint, /^[0-9a-f]{64}$/);
});
