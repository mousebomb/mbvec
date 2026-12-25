/**
 * 测试公共辅助：临时项目、测试配置、确定性假嵌入器。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { configPath, getDefaultConfig } from '../src/config.ts';
import type { Embedder } from '../src/embedder.ts';
import type { MbvecConfig, Workspace } from '../src/types.ts';

/** 创建独立的临时目录，测试结束由调用方清理。 */
export function makeTempDir(prefix = 'mbvec-test-'): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

export function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

/** 测试用配置：小维度、小分块上限，便于快速构造增量场景。 */
export function testConfig(overrides: Partial<MbvecConfig> = {}): MbvecConfig {
  return {
    ...getDefaultConfig(),
    dimension: 8,
    maxChunkChars: 200,
    chunkOverlap: 20,
    ...overrides,
  };
}

/** 创建带 `.vec/config.json` 的临时工作区。 */
export function setupWorkspace(config: MbvecConfig): Workspace {
  const root = makeTempDir('mbvec-project-');
  const vecDir = path.join(root, '.vec');
  mkdirSync(vecDir, { recursive: true });
  writeFileSync(configPath(vecDir), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return { root, vecDir };
}

/** 在项目内写文件，自动创建父目录。 */
export function writeProjectFile(root: string, relPath: string, content: string | Buffer): void {
  const abs = path.join(root, relPath);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

/** 基于文本哈希生成确定性的非零向量，仅用于测试增量与存储逻辑。 */
export function deterministicVector(text: string, dimension: number): number[] {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 16777619) >>> 0;
  }
  const vector: number[] = [];
  for (let i = 0; i < dimension; i++) {
    const byte = (hash >>> ((i * 5) % 24)) & 0xff;
    vector.push(0.05 + byte / 128);
  }
  return vector;
}

export type FakeBehavior = (texts: string[], callIndex: number) => number[][] | Promise<number[][]>;

/** 记录调用内容的假嵌入器；可注入 behavior 模拟失败或受控语义向量。 */
export class FakeEmbedder implements Embedder {
  readonly dimension: number;
  calls: string[][] = [];
  behavior?: FakeBehavior;

  constructor(dimension: number, behavior?: FakeBehavior) {
    this.dimension = dimension;
    this.behavior = behavior;
  }

  get embeddedTexts(): string[] {
    return this.calls.flat();
  }

  resetCalls(): void {
    this.calls = [];
  }

  async embed(texts: string[]): Promise<number[][]> {
    const callIndex = this.calls.length;
    this.calls.push([...texts]);
    if (this.behavior) return await this.behavior(texts, callIndex);
    return texts.map((text) => deterministicVector(text, this.dimension));
  }
}
