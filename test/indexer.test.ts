/**
 * 增量索引测试：全部使用假 Embedder，不依赖本机 Ollama。
 */

import assert from 'node:assert/strict';
import { chmodSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { computeConfigFingerprint } from '../src/config.ts';
import { getChunkCount, getFileCount, openReadonlyDb, readMeta } from '../src/db.ts';
import { EmbeddingError } from '../src/embedder.ts';
import { indexProject } from '../src/indexer.ts';
import { searchProject } from '../src/search.ts';
import type { MbvecConfig, Workspace } from '../src/types.ts';
import {
  FakeEmbedder,
  makeTempDir,
  removeDir,
  setupWorkspace,
  testConfig,
  writeProjectFile,
} from './helpers.ts';

/** root 用户不受 chmod 000 限制，相关权限用例在 root 下跳过。 */
function isRootUser(): boolean {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

function restoreMode(target: string, mode: number): void {
  try {
    chmodSync(target, mode);
  } catch {
    // 已移除时忽略
  }
}

/** 生成互不相同的短句正文，便于观察不同分块上限下的块数变化。 */
function uniqueParagraph(tag: string, count = 20): string {
  return Array.from({ length: count }, (_, i) => `${tag}${String(i).padStart(2, '0')}句。`).join('');
}

interface ChunkRow {
  path: string;
  chunk_index: number;
  content: string;
  content_hash: string;
  start_line: number;
  end_line: number;
  section_start: number;
  section_end: number;
  heading: string;
}

interface FileRow {
  path: string;
  mtime: number;
  size: number;
  hash: string;
}

/** 以只读方式读取索引快照，测试结束后立即关闭。 */
function readIndexSnapshot(workspace: Workspace): {
  meta: Record<string, string>;
  files: FileRow[];
  chunks: ChunkRow[];
  vectorRowIds: number[];
} {
  const db = openReadonlyDb(path.join(workspace.vecDir, 'index.db'));
  try {
    const meta = readMeta(db);
    const files = db
      .prepare('SELECT path, mtime, size, hash FROM files ORDER BY path')
      .all() as unknown as FileRow[];
    const chunks = db
      .prepare(
        `SELECT path, chunk_index, content, content_hash, start_line, end_line,
                section_start, section_end, heading
         FROM chunks ORDER BY path, chunk_index`,
      )
      .all() as unknown as ChunkRow[];
    const vectorRowIds = (
      db.prepare('SELECT rowid FROM chunk_vectors ORDER BY rowid').all() as unknown as Array<{ rowid: number }>
    ).map((row) => Number(row.rowid));
    return { meta, files, chunks, vectorRowIds };
  } finally {
    db.close();
  }
}

const APPLE_V1 = '# 苹果\n苹果是一种水果。\n\n# 香蕉\n香蕉是黄色的热带水果。\n\n# 火车\n火车在铁轨上运行。\n';

test('增量索引：mtime+size 未变跳过，仅变化块重嵌，touch 复用，删除文件清理', async () => {
  const config = testConfig({ dimension: 8, maxChunkChars: 200, chunkOverlap: 20 });
  const workspace = setupWorkspace(config);
  try {
    writeProjectFile(workspace.root, 'doc.md', APPLE_V1);
    writeProjectFile(workspace.root, 'other.ts', 'export const answer = 42;\n');
    writeProjectFile(workspace.root, 'ignored.md', '# 忽略我\n不应进入索引。\n');
    writeProjectFile(workspace.root, '.gitignore', 'ignored.md\n');

    const embedder = new FakeEmbedder(config.dimension);

    // 首次索引：3 个 Markdown 块 + 1 个代码块
    const first = await indexProject({ workspace, config, embedder, cwd: workspace.root });
    assert.equal(first.scannedFiles, 2, '.gitignore 忽略的文件不计入扫描');
    assert.equal(first.changedFiles, 2);
    assert.equal(first.deletedFiles, 0);
    assert.equal(first.totalChunks, 4);
    assert.equal(first.newEmbeddings, 4);
    assert.equal(first.reusedEmbeddings, 0);
    assert.equal(first.failedFiles, 0);
    assert.equal(first.aborted, false);
    assert.equal(embedder.embeddedTexts.length, 4);

    let snapshot = readIndexSnapshot(workspace);
    assert.deepEqual(
      snapshot.files.map((file) => file.path),
      ['doc.md', 'other.ts'],
    );
    assert.equal(snapshot.chunks.length, 4);
    assert.deepEqual(snapshot.vectorRowIds, snapshot.chunks.map((_, i) => i + 1).sort((a, b) => a - b));
    // 每条 chunk 都有一条同 rowid 的向量
    const dbCheck = openReadonlyDb(path.join(workspace.vecDir, 'index.db'));
    try {
      const chunkIds = (
        dbCheck.prepare('SELECT id FROM chunks ORDER BY id').all() as unknown as Array<{ id: number }>
      ).map((row) => row.id);
      assert.deepEqual(snapshot.vectorRowIds, chunkIds);
    } finally {
      dbCheck.close();
    }

    // 第二次运行：mtime 与 size 未变，全部跳过，不调用嵌入器
    embedder.resetCalls();
    const second = await indexProject({ workspace, config, embedder, cwd: workspace.root });
    assert.equal(second.scannedFiles, 2);
    assert.equal(second.changedFiles, 0);
    assert.equal(second.newEmbeddings, 0);
    assert.equal(second.reusedEmbeddings, 0);
    assert.equal(second.totalChunks, 4);
    assert.equal(second.failedFiles, 0);
    assert.equal(embedder.calls.length, 0, '未变化文件不应触发嵌入请求');

    // 仅 touch 改变 mtime（内容、大小不变）：会重新分块，但全部按内容哈希复用，不请求嵌入
    const docPath = path.join(workspace.root, 'doc.md');
    const future = new Date(Date.now() + 60_000);
    utimesSync(docPath, future, future);
    embedder.resetCalls();
    const touched = await indexProject({ workspace, config, embedder, cwd: workspace.root });
    assert.equal(touched.changedFiles, 1);
    assert.equal(touched.totalChunks, 4);
    assert.equal(touched.newEmbeddings, 0);
    assert.equal(touched.reusedEmbeddings, 3);
    assert.equal(touched.failedFiles, 0);
    assert.equal(embedder.calls.length, 0, '只改 mtime 时应复用全部向量');

    // 仅修改“火车”段的正文：只有该块重新嵌入，另外两个块复用
    const modified = APPLE_V1.replace('火车在铁轨上运行。', '火车在铁轨上高速运行。');
    writeFileSync(docPath, modified, 'utf8');
    embedder.resetCalls();
    const changed = await indexProject({ workspace, config, embedder, cwd: workspace.root });
    assert.equal(changed.scannedFiles, 2);
    assert.equal(changed.changedFiles, 1);
    assert.equal(changed.deletedFiles, 0);
    assert.equal(changed.totalChunks, 4);
    assert.equal(changed.newEmbeddings, 1);
    assert.equal(changed.reusedEmbeddings, 2);
    assert.equal(changed.failedFiles, 0);
    assert.equal(embedder.calls.length, 1);
    assert.equal(embedder.embeddedTexts.length, 1);
    assert.match(embedder.embeddedTexts[0]!, /火车在铁轨上高速运行/);
    assert.ok(!embedder.embeddedTexts.some((text) => text.includes('苹果') || text.includes('香蕉')));

    snapshot = readIndexSnapshot(workspace);
    assert.equal(snapshot.chunks.filter((chunk) => chunk.path === 'doc.md').length, 3);
    assert.equal(snapshot.chunks.filter((chunk) => chunk.path === 'other.ts').length, 1);
    assert.ok(snapshot.chunks.some((chunk) => chunk.content.includes('火车在铁轨上高速运行')));
    assert.ok(!snapshot.chunks.some((chunk) => chunk.content.includes('火车在铁轨上运行。')));
    assert.equal(snapshot.meta.model, config.model);
    assert.equal(snapshot.meta.dimension, String(config.dimension));
    assert.equal(snapshot.meta.config_fingerprint, computeConfigFingerprint(config));
    assert.equal(snapshot.files.find((file) => file.path === 'doc.md')!.hash.length, 64);

    // 删除 other.ts：对应文件和块/向量被清理，其余不受影响
    rmSync(path.join(workspace.root, 'other.ts'));
    embedder.resetCalls();
    const deleted = await indexProject({ workspace, config, embedder, cwd: workspace.root });
    assert.equal(deleted.scannedFiles, 1);
    assert.equal(deleted.changedFiles, 0);
    assert.equal(deleted.deletedFiles, 1);
    assert.equal(deleted.deletedChunks, 1);
    assert.equal(deleted.totalChunks, 3);
    assert.equal(deleted.newEmbeddings, 0);
    assert.equal(deleted.reusedEmbeddings, 0);
    assert.equal(deleted.failedFiles, 0);
    assert.equal(embedder.calls.length, 0);

    snapshot = readIndexSnapshot(workspace);
    assert.deepEqual(
      snapshot.files.map((file) => file.path),
      ['doc.md'],
    );
    assert.equal(snapshot.chunks.length, 3);
    assert.equal(snapshot.vectorRowIds.length, 3);
    assert.ok(snapshot.chunks.every((chunk) => chunk.path === 'doc.md'));

    // 只读校验函数与文件统计一致
    const db = openReadonlyDb(path.join(workspace.vecDir, 'index.db'));
    try {
      assert.equal(getFileCount(db), 1);
      assert.equal(getChunkCount(db), 3);
    } finally {
      db.close();
    }
  } finally {
    removeDir(workspace.root);
  }
});

test('增量索引：嵌入失败不改动旧文件状态，下次运行继续补齐', async () => {
  const config = testConfig({ dimension: 8, maxChunkChars: 200, chunkOverlap: 20 });
  const workspace = setupWorkspace(config);
  try {
    const oldDoc = '# 旧标题\n旧内容甲。\n\n# 旧标题二\n旧内容乙。\n';
    const newDoc = '# 新标题\n新内容甲，并且多写几个字。\n\n# 新标题二\n新内容乙，同样多写几个字。\n';
    writeProjectFile(workspace.root, 'stable.md', '# 稳定\n这个文件不会变化。\n');
    writeProjectFile(workspace.root, 'doc.md', oldDoc);

    const embedder = new FakeEmbedder(config.dimension);
    const initial = await indexProject({ workspace, config, embedder, cwd: workspace.root });
    assert.equal(initial.totalChunks, 3);
    assert.equal(initial.newEmbeddings, 3);
    const before = readIndexSnapshot(workspace);

    // 修改 doc.md 为两块新内容
    writeProjectFile(workspace.root, 'doc.md', newDoc);

    // 第一次重跑：嵌入新内容时失败（非致命错误），不得写入任何半成品
    let shouldFail = true;
    embedder.resetCalls();
    embedder.behavior = async (texts) => {
      if (shouldFail && texts.some((text) => text.includes('新标题'))) {
        throw new Error('模拟嵌入服务临时失败');
      }
      return texts.map((text) => Array.from({ length: 8 }, (_, i) => 0.1 + ((text.length + i) % 7) / 10));
    };
    const failed = await indexProject({ workspace, config, embedder, cwd: workspace.root });
    assert.equal(failed.failedFiles, 1);
    assert.equal(failed.failedChunks, 2);
    assert.equal(failed.aborted, false);
    assert.equal(failed.newEmbeddings, 0);
    assert.equal(failed.reusedEmbeddings, 0);
    assert.equal(failed.totalChunks, 3, '失败文件仍保留旧块');
    assert.ok(failed.errors.some((message) => message.startsWith('doc.md') && message.includes('模拟嵌入服务临时失败')));
    assert.equal(embedder.calls.length, 1, '只应为变化文件发起一次嵌入调用');

    // 失败后数据库与失败前完全一致：旧块、旧文件哈希、旧向量都还在
    const afterFailure = readIndexSnapshot(workspace);
    assert.deepEqual(afterFailure.files, before.files);
    assert.deepEqual(afterFailure.chunks, before.chunks);
    assert.deepEqual(afterFailure.vectorRowIds, before.vectorRowIds);
    assert.ok(afterFailure.chunks.some((chunk) => chunk.content.includes('旧内容甲')));
    assert.ok(!afterFailure.chunks.some((chunk) => chunk.content.includes('新内容甲')));

    // 第二次重跑：嵌入成功，只补 doc.md 的两个新块；stable.md 因 mtime/size 未变被跳过
    shouldFail = false;
    embedder.resetCalls();
    const recovered = await indexProject({ workspace, config, embedder, cwd: workspace.root });
    assert.equal(recovered.failedFiles, 0);
    assert.equal(recovered.failedChunks, 0);
    assert.equal(recovered.changedFiles, 1);
    assert.equal(recovered.newEmbeddings, 2);
    assert.equal(recovered.reusedEmbeddings, 0);
    assert.equal(recovered.totalChunks, 3);
    assert.equal(embedder.calls.length, 1);
    assert.equal(embedder.embeddedTexts.length, 2);
    assert.ok(embedder.embeddedTexts.every((text) => text.includes('新标题') || text.includes('新内容')));
    assert.ok(!embedder.embeddedTexts.some((text) => text.includes('稳定')), '稳定文件不应重新嵌入');

    const afterRecovery = readIndexSnapshot(workspace);
    assert.equal(afterRecovery.chunks.filter((chunk) => chunk.path === 'doc.md').length, 2);
    assert.ok(afterRecovery.chunks.some((chunk) => chunk.content.includes('新内容甲')));
    assert.ok(afterRecovery.chunks.some((chunk) => chunk.content.includes('新内容乙')));
    assert.ok(!afterRecovery.chunks.some((chunk) => chunk.content.includes('旧内容甲')));
    assert.equal(afterRecovery.vectorRowIds.length, 3);
    assert.equal(afterRecovery.chunks.length, 3);
  } finally {
    removeDir(workspace.root);
  }
});

test('增量索引：连接失败等致命错误立即中止并保留已提交部分', async () => {
  const config = testConfig({ dimension: 8 });
  const workspace = setupWorkspace(config);
  try {
    writeProjectFile(workspace.root, 'a.md', '# A\n第一个文件。\n');
    writeProjectFile(workspace.root, 'b.md', '# B\n第二个文件。\n');

    const embedder = new FakeEmbedder(config.dimension);
    embedder.behavior = async () => {
      throw new EmbeddingError('unreachable', '无法连接 Ollama（测试模拟）');
    };
    const aborted = await indexProject({ workspace, config, embedder, cwd: workspace.root });
    assert.equal(aborted.aborted, true);
    assert.equal(aborted.failedFiles, 1);
    assert.equal(aborted.totalChunks, 0);
    assert.equal(aborted.newEmbeddings, 0);
    assert.equal(embedder.calls.length, 1, '致命错误后不应继续请求后续文件');
    const meta = readIndexSnapshot(workspace).meta;
    assert.equal(meta.config_fingerprint, undefined, '中止时不应确认配置指纹');

    // 下一次连接恢复：两个文件都能成功建立索引
    embedder.behavior = undefined;
    embedder.resetCalls();
    const ok = await indexProject({ workspace, config, embedder, cwd: workspace.root });
    assert.equal(ok.aborted, false);
    assert.equal(ok.failedFiles, 0);
    assert.equal(ok.totalChunks, 2);
    assert.equal(ok.newEmbeddings, 2);
    assert.equal(readIndexSnapshot(workspace).meta.config_fingerprint, computeConfigFingerprint(config));
  } finally {
    removeDir(workspace.root);
  }
});

test('索引范围：遵守 .gitignore（含嵌套）、跳过生成目录、二进制与超限文件', async () => {
  const config = testConfig({ dimension: 8, maxFileBytes: 100, maxChunkChars: 200, chunkOverlap: 20 });
  const workspace = setupWorkspace(config);
  try {
    writeProjectFile(workspace.root, 'ok.md', '# 正常\n短文档。\n');
    writeProjectFile(workspace.root, 'docs/keep.md', '# 文档\n保留的文件。\n');
    writeProjectFile(workspace.root, 'ignored.md', '# 被忽略\n不应进入索引。\n');
    writeProjectFile(workspace.root, '.gitignore', 'ignored.md\n');
    writeProjectFile(workspace.root, 'node_modules/pkg/readme.md', '# 依赖\n不应索引。\n');
    writeProjectFile(workspace.root, 'dist/bundle.md', '# 产物\n不应索引。\n');
    writeProjectFile(workspace.root, 'docs/secret.md', '# 秘密\n不应索引。\n');
    writeProjectFile(workspace.root, 'docs/.gitignore', 'secret.md\n');
    writeProjectFile(workspace.root, 'image.png', 'not indexed');
    writeProjectFile(workspace.root, 'binary.md', Buffer.concat([Buffer.from('# 二进制\n'), Buffer.from([0]), Buffer.from('含 NUL 字节')]));
    writeProjectFile(workspace.root, 'huge.md', `# 超限\n${'长'.repeat(200)}\n`);
    writeProjectFile(workspace.root, '.vec/should-not-index.md', '# 本地数据\n不应索引。\n');

    const embedder = new FakeEmbedder(config.dimension);
    const summary = await indexProject({ workspace, config, embedder, cwd: workspace.root });
    // 发现阶段：ok.md、docs/keep.md、binary.md、huge.md（后两者随后因内容被跳过）
    assert.equal(summary.scannedFiles, 4);
    assert.equal(summary.skippedFiles, 2);
    assert.equal(summary.changedFiles, 2);
    assert.equal(summary.totalChunks, 2);
    assert.equal(summary.newEmbeddings, 2);
    assert.equal(summary.failedFiles, 0);

    const snapshot = readIndexSnapshot(workspace);
    assert.deepEqual(
      snapshot.files.map((file) => file.path),
      ['docs/keep.md', 'ok.md'],
    );
    assert.ok(snapshot.chunks.every((chunk) => chunk.path === 'docs/keep.md' || chunk.path === 'ok.md'));

    // 已索引文件后来变成二进制：不加入 seen，由清理阶段移除旧索引
    writeProjectFile(workspace.root, 'ok.md', Buffer.concat([Buffer.from([0]), Buffer.from('binary now')]));
    const afterBinary = await indexProject({ workspace, config, embedder, cwd: workspace.root });
    assert.equal(afterBinary.skippedFiles, 3, 'ok.md、binary.md、huge.md 均被跳过');
    assert.equal(afterBinary.deletedFiles, 1);
    assert.equal(afterBinary.deletedChunks, 1);
    assert.equal(afterBinary.totalChunks, 1);
    assert.deepEqual(
      readIndexSnapshot(workspace).files.map((file) => file.path),
      ['docs/keep.md'],
    );
  } finally {
    removeDir(workspace.root);
  }
});

test('模型或维度与索引记录不一致时报错，不静默混用', async () => {
  const config = testConfig({ dimension: 8, model: 'model-a' });
  const workspace = setupWorkspace(config);
  try {
    writeProjectFile(workspace.root, 'doc.md', APPLE_V1);
    const embedder = new FakeEmbedder(config.dimension);
    await indexProject({ workspace, config, embedder, cwd: workspace.root });
    const before = readIndexSnapshot(workspace);
    embedder.resetCalls();

    const otherModel: MbvecConfig = { ...config, model: 'model-b' };
    await assert.rejects(
      indexProject({ workspace, config: otherModel, embedder, cwd: workspace.root }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /model-b/);
        assert.match(error.message, /model-a/);
        assert.match(error.message, /\.vec/);
        assert.match(error.message, /重新/);
        return true;
      },
    );
    const otherDimension: MbvecConfig = { ...config, dimension: 4 };
    await assert.rejects(
      indexProject({ workspace, config: otherDimension, embedder, cwd: workspace.root }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /向量维度/);
        assert.match(error.message, /\.vec/);
        return true;
      },
    );
    assert.equal(embedder.calls.length, 0, '配置冲突时不应调用嵌入器');
    const after = readIndexSnapshot(workspace);
    assert.deepEqual(after, before, '冲突报错后索引应保持不变');
  } finally {
    removeDir(workspace.root);
  }
});

test('分块配置变化会全量重分块并复用可复用向量；请求参数变化不触发重分块', async () => {
  const configA = testConfig({ dimension: 8, maxChunkChars: 200, chunkOverlap: 20 });
  const workspace = setupWorkspace(configA);
  try {
    // 使用互不相同的短句，避免周期性文本恰好切出相同内容的块而触发同文件去重
    const uniqueSentences = Array.from(
      { length: 20 },
      (_, i) => `第${String(i).padStart(2, '0')}句内容。`,
    ).join('');
    writeProjectFile(workspace.root, 'long.md', `# 长文\n${uniqueSentences}\n`);
    writeProjectFile(workspace.root, 'small.md', '# 小文档\n很短的内容。\n');
    const embedder = new FakeEmbedder(configA.dimension);

    const initial = await indexProject({ workspace, config: configA, embedder, cwd: workspace.root });
    assert.equal(initial.totalChunks, 2, '初始配置下 long.md 与 small.md 各 1 块');
    assert.equal(initial.newEmbeddings, 2);
    assert.equal(readIndexSnapshot(workspace).meta.config_fingerprint, computeConfigFingerprint(configA));

    // 缩小 maxChunkChars（属于分块指纹）：全部文件强制重新分块
    const configB: MbvecConfig = { ...configA, maxChunkChars: 30, chunkOverlap: 5 };
    embedder.resetCalls();
    const rechunked = await indexProject({ workspace, config: configB, embedder, cwd: workspace.root });
    assert.equal(rechunked.changedFiles, 2, '分块指纹变化时全部文件重新处理');
    assert.equal(rechunked.deletedFiles, 0);
    assert.equal(rechunked.failedFiles, 0);
    assert.ok(rechunked.totalChunks > initial.totalChunks, '更小的上限应切出更多块');
    // small.md 整块内容未变，复用 1 个旧向量；long.md 新切出的块内容哈希均未出现，全部新嵌入
    assert.equal(rechunked.reusedEmbeddings, 1);
    assert.equal(rechunked.newEmbeddings, rechunked.totalChunks - 1);
    assert.equal(embedder.calls.length, 1, '只有 long.md 需要请求嵌入');
    assert.ok(embedder.embeddedTexts.every((text) => text.includes('长文')));
    let snapshot = readIndexSnapshot(workspace);
    assert.equal(snapshot.meta.config_fingerprint, computeConfigFingerprint(configB));
    assert.equal(snapshot.chunks.filter((chunk) => chunk.path === 'small.md').length, 1);
    assert.equal(snapshot.chunks.filter((chunk) => chunk.path === 'long.md').length, rechunked.totalChunks - 1);

    // 指纹已更新：再次运行无变化，跳过全部文件
    embedder.resetCalls();
    const again = await indexProject({ workspace, config: configB, embedder, cwd: workspace.root });
    assert.equal(again.changedFiles, 0);
    assert.equal(again.newEmbeddings, 0);
    assert.equal(again.reusedEmbeddings, 0);
    assert.equal(embedder.calls.length, 0);

    // 仅修改 batchSize/timeoutMs/ollamaUrl 不影响分块指纹，不重新分块
    const configC: MbvecConfig = {
      ...configB,
      batchSize: 7,
      timeoutMs: 30_000,
      ollamaUrl: 'http://127.0.0.1:11435',
    };
    embedder.resetCalls();
    const sameFingerprint = await indexProject({ workspace, config: configC, embedder, cwd: workspace.root });
    assert.equal(sameFingerprint.changedFiles, 0);
    assert.equal(sameFingerprint.totalChunks, rechunked.totalChunks);
    assert.equal(embedder.calls.length, 0);
    snapshot = readIndexSnapshot(workspace);
    assert.equal(snapshot.meta.config_fingerprint, computeConfigFingerprint(configC));
  } finally {
    removeDir(workspace.root);
  }
});

test('显式索引子路径只清理该范围内的旧文件，不影响范围外索引', async () => {
  const config = testConfig({ dimension: 8 });
  const workspace = setupWorkspace(config);
  try {
    writeProjectFile(workspace.root, 'docs/a.md', '# A\n文档 A。\n');
    writeProjectFile(workspace.root, 'docs/b.md', '# B\n文档 B。\n');
    writeProjectFile(workspace.root, 'src/main.ts', 'export const main = 1;\n');
    const embedder = new FakeEmbedder(config.dimension);

    const initial = await indexProject({ workspace, config, embedder, cwd: workspace.root });
    assert.equal(initial.totalChunks, 3);

    // 删除 docs/b.md，但只对 docs 子目录执行增量索引
    rmSync(path.join(workspace.root, 'docs/b.md'));
    // 同时删除范围外的 src/main.ts，本次显式目标不应清理它
    rmSync(path.join(workspace.root, 'src/main.ts'));
    embedder.resetCalls();
    const scoped = await indexProject({
      workspace,
      config,
      embedder,
      cwd: path.join(workspace.root, 'docs'),
      targets: ['.'],
    });
    assert.equal(scoped.scannedFiles, 1);
    assert.equal(scoped.changedFiles, 0, 'docs/a.md 未变化，跳过');
    assert.equal(scoped.deletedFiles, 1);
    assert.equal(scoped.totalChunks, 2, 'docs/a.md 与范围外的 src/main.ts 都保留');
    const snapshot = readIndexSnapshot(workspace);
    assert.deepEqual(
      snapshot.files.map((file) => file.path),
      ['docs/a.md', 'src/main.ts'],
    );

    // 索引单个显式文件（相对 cwd 解析）
    writeProjectFile(workspace.root, 'docs/c.md', '# C\n新增文档。\n');
    const single = await indexProject({
      workspace,
      config,
      embedder,
      cwd: workspace.root,
      targets: ['docs/c.md'],
    });
    assert.equal(single.scannedFiles, 1);
    assert.equal(single.changedFiles, 1);
    assert.equal(single.deletedFiles, 0, '只索引单个文件不应清理其他目录');
    assert.equal(single.totalChunks, 3);
  } finally {
    removeDir(workspace.root);
  }
});

test('回归：.gitignore 不可读时索引中止，不索引 secret、不改动旧索引', async (t) => {
  if (isRootUser()) {
    t.skip('root 用户不受 chmod 000 限制');
    return;
  }
  const config = testConfig({ dimension: 8 });
  const workspace = setupWorkspace(config);
  const gitignorePath = path.join(workspace.root, '.gitignore');
  try {
    writeProjectFile(workspace.root, '.gitignore', 'secret.md\n');
    writeProjectFile(workspace.root, 'keep.md', '# 保留\n旧的安全内容。\n');
    writeProjectFile(workspace.root, 'secret.md', '# 秘密\n被忽略的敏感内容。\n');
    const embedder = new FakeEmbedder(config.dimension);
    const first = await indexProject({ workspace, config, embedder, cwd: workspace.root });
    assert.deepEqual(first.scanErrors, []);
    assert.equal(first.totalChunks, 1);
    const before = readIndexSnapshot(workspace);
    assert.deepEqual(
      before.files.map((file) => file.path),
      ['keep.md'],
    );

    // 制造“若 fail-open 就会泄露并误删”的条件：keep.md 消失、.gitignore 不可读
    rmSync(path.join(workspace.root, 'keep.md'));
    chmodSync(gitignorePath, 0o000);
    embedder.resetCalls();
    await assert.rejects(
      indexProject({ workspace, config, embedder, cwd: workspace.root }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /无法读取忽略规则/);
        assert.match(error.message, /\.gitignore/);
        assert.match(error.message, /已中止扫描/);
        return true;
      },
    );

    // 发现阶段即中止：未调用嵌入器，旧索引（含已删除的 keep.md 记录）原样保留，secret 未入库
    assert.equal(embedder.calls.length, 0);
    const after = readIndexSnapshot(workspace);
    assert.deepEqual(after, before);
    assert.ok(after.chunks.every((chunk) => !chunk.content.includes('秘密')));
  } finally {
    restoreMode(gitignorePath, 0o644);
    removeDir(workspace.root);
  }
});

test('回归：不可读目录记录扫描错误并保留旧索引，其他文件仍可更新，恢复后正常清理', async (t) => {
  if (isRootUser()) {
    t.skip('root 用户不受 chmod 000 限制');
    return;
  }
  const config = testConfig({ dimension: 8, maxChunkChars: 200, chunkOverlap: 20 });
  const workspace = setupWorkspace(config);
  const lockedDir = path.join(workspace.root, 'locked');
  try {
    writeProjectFile(workspace.root, 'keep.md', '# 保留\n旧内容。\n');
    writeProjectFile(workspace.root, 'locked/a.md', '# A\n锁定目录甲。\n');
    writeProjectFile(workspace.root, 'locked/b.md', '# B\n锁定目录乙。\n');
    const embedder = new FakeEmbedder(config.dimension);
    const initial = await indexProject({ workspace, config, embedder, cwd: workspace.root });
    assert.equal(initial.totalChunks, 3);
    const before = readIndexSnapshot(workspace);
    const lockedBefore = before.chunks.filter((chunk) => chunk.path.startsWith('locked/'));

    // 锁定目录，同时修改根目录下的可读文件
    chmodSync(lockedDir, 0o000);
    writeProjectFile(workspace.root, 'keep.md', '# 保留\n全新的内容，比原来更长一些。\n');
    embedder.resetCalls();
    const result = await indexProject({ workspace, config, embedder, cwd: workspace.root }).finally(() =>
      restoreMode(lockedDir, 0o755),
    );
    const after = readIndexSnapshot(workspace);

    // 本轮必须判定失败，但不能删除不可读目录的旧索引
    assert.equal(result.scanErrors.length, 1);
    assert.match(result.scanErrors[0]!, /无法读取目录 locked/);
    assert.match(result.scanErrors[0]!, /EACCES|EPERM/);
    assert.equal(result.aborted, false);
    assert.equal(result.failedFiles, 0);
    assert.equal(result.deletedFiles, 0);
    assert.equal(result.deletedChunks, 0);
    assert.deepEqual(result.errors, []);

    // 可读文件仍可正常增量更新
    assert.equal(result.changedFiles, 1);
    assert.equal(result.newEmbeddings, 1);
    assert.equal(result.reusedEmbeddings, 0);
    assert.equal(result.totalChunks, 3);
    assert.equal(embedder.calls.length, 1);
    assert.equal(embedder.embeddedTexts.length, 1);
    assert.match(embedder.embeddedTexts[0]!, /全新的内容/);

    // 旧索引完整性：locked/* 原样保留，keep.md 更新为新内容，向量一一对应
    assert.deepEqual(
      after.files.map((file) => file.path),
      ['keep.md', 'locked/a.md', 'locked/b.md'],
    );
    assert.deepEqual(
      after.chunks.filter((chunk) => chunk.path.startsWith('locked/')),
      lockedBefore,
    );
    assert.ok(after.chunks.some((chunk) => chunk.path === 'keep.md' && chunk.content.includes('全新的内容')));
    assert.equal(after.vectorRowIds.length, 3);

    // 恢复权限并删除 locked/b.md：状态重新确定，删除清理恢复正常
    rmSync(path.join(lockedDir, 'b.md'));
    embedder.resetCalls();
    const recovered = await indexProject({ workspace, config, embedder, cwd: workspace.root });
    assert.deepEqual(recovered.scanErrors, []);
    assert.equal(recovered.changedFiles, 0);
    assert.equal(recovered.deletedFiles, 1);
    assert.equal(recovered.deletedChunks, 1);
    assert.equal(recovered.totalChunks, 2);
    assert.equal(embedder.calls.length, 0);
    assert.deepEqual(
      readIndexSnapshot(workspace).files.map((file) => file.path),
      ['keep.md', 'locked/a.md'],
    );
  } finally {
    restoreMode(lockedDir, 0o755);
    removeDir(workspace.root);
  }
});

test('回归：局部索引不更新全局指纹，随后全量索引仍强制补切范围外文件', async () => {
  const configA = testConfig({ dimension: 8, maxChunkChars: 200, chunkOverlap: 20 });
  const workspace = setupWorkspace(configA);
  try {
    writeProjectFile(workspace.root, 'docs/a.md', `# 文档A\n${uniqueParagraph('甲')}\n`);
    writeProjectFile(workspace.root, 'outside/b.md', `# 文档B\n${uniqueParagraph('乙')}\n`);
    const embedder = new FakeEmbedder(configA.dimension);

    const initial = await indexProject({ workspace, config: configA, embedder, cwd: workspace.root });
    assert.equal(initial.totalChunks, 2, '初始配置下两个文件各 1 块');
    const fingerprintA = computeConfigFingerprint(configA);
    const fingerprintB = computeConfigFingerprint({ ...configA, maxChunkChars: 30, chunkOverlap: 5 });
    assert.equal(readIndexSnapshot(workspace).meta.config_fingerprint, fingerprintA);
    const outsideBefore = readIndexSnapshot(workspace).chunks.find((chunk) => chunk.path === 'outside/b.md')!;

    // 指纹变化后只索引 docs 子目录
    const configB: MbvecConfig = { ...configA, maxChunkChars: 30, chunkOverlap: 5 };
    embedder.resetCalls();
    const partial = await indexProject({
      workspace,
      config: configB,
      embedder,
      cwd: workspace.root,
      targets: ['docs'],
    });
    const snapPartial = readIndexSnapshot(workspace);
    const docsChunks = snapPartial.chunks.filter((chunk) => chunk.path === 'docs/a.md');
    const outsidePartial = snapPartial.chunks.filter((chunk) => chunk.path === 'outside/b.md');

    assert.deepEqual(partial.scanErrors, []);
    assert.equal(partial.failedFiles, 0);
    assert.equal(partial.changedFiles, 1);
    assert.equal(partial.deletedFiles, 0);
    assert.ok(docsChunks.length > 1, 'docs/a.md 已按新分块配置重切');
    assert.equal(outsidePartial.length, 1, '范围外文件仍保持旧分块');
    assert.deepEqual(outsidePartial[0], outsideBefore);
    assert.equal(partial.totalChunks, docsChunks.length + 1);
    assert.equal(partial.newEmbeddings, docsChunks.length);
    assert.equal(
      snapPartial.meta.config_fingerprint,
      fingerprintA,
      '局部索引绝不能提前写入新的全局配置指纹',
    );

    // 随后全量索引：必须仍按 forceAll 处理，范围外文件被补切，docs 复用已有向量
    embedder.resetCalls();
    const full = await indexProject({ workspace, config: configB, embedder, cwd: workspace.root });
    const snapFull = readIndexSnapshot(workspace);
    const docsFull = snapFull.chunks.filter((chunk) => chunk.path === 'docs/a.md');
    const outsideFull = snapFull.chunks.filter((chunk) => chunk.path === 'outside/b.md');

    assert.deepEqual(full.scanErrors, []);
    assert.equal(full.failedFiles, 0);
    assert.equal(full.changedFiles, 2, '全量索引不应把范围外文件当成已是最新而跳过');
    assert.equal(full.deletedFiles, 0);
    assert.ok(outsideFull.length > 1, 'outside/b.md 在全量索引后应按新配置重切');
    assert.equal(full.totalChunks, docsFull.length + outsideFull.length);
    assert.equal(full.reusedEmbeddings, docsChunks.length, 'docs 重切后内容哈希未变，应复用向量');
    assert.equal(full.newEmbeddings, outsideFull.length, '只有范围外文件的新块需要嵌入');
    assert.equal(embedder.calls.length, 1);
    assert.ok(embedder.embeddedTexts.every((text) => text.includes('文档B') || text.includes('乙')));
    assert.deepEqual(
      docsFull.map((chunk) => chunk.content_hash),
      docsChunks.map((chunk) => chunk.content_hash),
    );
    assert.equal(snapFull.meta.config_fingerprint, fingerprintB, '全量完整成功后才确认新指纹');

    // 指纹确认后再次全量：没有变化，不再嵌入
    embedder.resetCalls();
    const again = await indexProject({ workspace, config: configB, embedder, cwd: workspace.root });
    assert.equal(again.changedFiles, 0);
    assert.equal(again.totalChunks, full.totalChunks);
    assert.equal(embedder.calls.length, 0);
  } finally {
    removeDir(workspace.root);
  }
});

test('回归：全量索引存在扫描错误时也不确认新指纹，恢复后全量补齐', async (t) => {
  if (isRootUser()) {
    t.skip('root 用户不受 chmod 000 限制');
    return;
  }
  const configA = testConfig({ dimension: 8, maxChunkChars: 200, chunkOverlap: 20 });
  const workspace = setupWorkspace(configA);
  const lockedDir = path.join(workspace.root, 'locked');
  try {
    writeProjectFile(workspace.root, 'locked/a.md', `# 锁定\n${uniqueParagraph('甲')}\n`);
    writeProjectFile(workspace.root, 'outside/b.md', `# 外部\n${uniqueParagraph('乙')}\n`);
    const embedder = new FakeEmbedder(configA.dimension);
    const initial = await indexProject({ workspace, config: configA, embedder, cwd: workspace.root });
    assert.equal(initial.totalChunks, 2);
    const fingerprintA = computeConfigFingerprint(configA);
    const before = readIndexSnapshot(workspace);

    const configB: MbvecConfig = { ...configA, maxChunkChars: 30, chunkOverlap: 5 };
    const fingerprintB = computeConfigFingerprint(configB);

    // 指纹变化后执行全量索引，但 locked 目录不可读：本轮失败，不能确认新指纹
    chmodSync(lockedDir, 0o000);
    embedder.resetCalls();
    const partial = await indexProject({ workspace, config: configB, embedder, cwd: workspace.root }).finally(() =>
      restoreMode(lockedDir, 0o755),
    );
    const snapPartial = readIndexSnapshot(workspace);
    assert.equal(partial.scanErrors.length, 1);
    assert.match(partial.scanErrors[0]!, /无法读取目录 locked/);
    assert.equal(partial.failedFiles, 0);
    assert.equal(partial.changedFiles, 1);
    assert.equal(partial.deletedFiles, 0);
    assert.ok(snapPartial.chunks.filter((chunk) => chunk.path === 'outside/b.md').length > 1);
    assert.deepEqual(
      snapPartial.chunks.filter((chunk) => chunk.path === 'locked/a.md'),
      before.chunks.filter((chunk) => chunk.path === 'locked/a.md'),
      '不可读范围的旧分块保持不变',
    );
    assert.equal(snapPartial.meta.config_fingerprint, fingerprintA, '扫描错误导致的失败不得确认新指纹');

    // 权限恢复后重新全量索引：强制补齐 locked/a.md，范围外已切块复用
    embedder.resetCalls();
    const full = await indexProject({ workspace, config: configB, embedder, cwd: workspace.root });
    const snapFull = readIndexSnapshot(workspace);
    const lockedChunks = snapFull.chunks.filter((chunk) => chunk.path === 'locked/a.md');
    const outsideChunks = snapFull.chunks.filter((chunk) => chunk.path === 'outside/b.md');
    assert.deepEqual(full.scanErrors, []);
    assert.equal(full.failedFiles, 0);
    assert.equal(full.changedFiles, 2);
    assert.ok(lockedChunks.length > 1, 'locked/a.md 恢复后应按新配置补切');
    assert.equal(full.totalChunks, lockedChunks.length + outsideChunks.length);
    assert.equal(full.newEmbeddings, lockedChunks.length);
    assert.equal(full.reusedEmbeddings, outsideChunks.length);
    assert.equal(embedder.calls.length, 1);
    assert.ok(embedder.embeddedTexts.every((text) => text.includes('锁定') || text.includes('甲')));
    assert.equal(snapFull.meta.config_fingerprint, fingerprintB);
  } finally {
    restoreMode(lockedDir, 0o755);
    removeDir(workspace.root);
  }
});

test('回归：显式符号链接祖先越出项目根时拒绝索引，旧索引保持不变', async () => {
  const config = testConfig({ dimension: 8 });
  const workspace = setupWorkspace(config);
  const outside = makeTempDir('mbvec-outside-');
  try {
    writeProjectFile(workspace.root, 'keep.md', '# 保留\n正常内容。\n');
    writeProjectFile(outside, 'secret.md', '# 外部秘密\n不应被索引。\n');
    symlinkSync(outside, path.join(workspace.root, 'linkdir'));
    const embedder = new FakeEmbedder(config.dimension);
    const initial = await indexProject({ workspace, config, embedder, cwd: workspace.root });
    assert.equal(initial.totalChunks, 1);
    const before = readIndexSnapshot(workspace);
    embedder.resetCalls();

    await assert.rejects(
      indexProject({
        workspace,
        config,
        embedder,
        cwd: workspace.root,
        targets: ['linkdir/secret.md'],
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /真实位置在项目根目录之外/);
        assert.match(error.message, /linkdir\/secret\.md/);
        return true;
      },
    );
    await assert.rejects(
      indexProject({ workspace, config, embedder, cwd: workspace.root, targets: ['linkdir'] }),
      /不支持索引符号链接/,
    );

    assert.equal(embedder.calls.length, 0);
    const after = readIndexSnapshot(workspace);
    assert.deepEqual(after, before);
    assert.ok(after.chunks.every((chunk) => chunk.path === 'keep.md'));
    assert.ok(!after.files.some((file) => file.path.includes('secret')));
  } finally {
    removeDir(workspace.root);
    removeDir(outside);
  }
});

test('回归：首次索引因模型不存在失败后，修正模型无需删除 .vec 即可成功', async () => {
  const badConfig = testConfig({ dimension: 8, model: 'missing-model' });
  const workspace = setupWorkspace(badConfig);
  try {
    writeProjectFile(workspace.root, 'doc.md', APPLE_V1);
    const failingEmbedder = new FakeEmbedder(8, async () => {
      throw new EmbeddingError(
        'model_missing',
        'Ollama 中不存在模型「missing-model」（HTTP 404）。请先运行 ollama pull missing-model',
      );
    });
    const failed = await indexProject({
      workspace,
      config: badConfig,
      embedder: failingEmbedder,
      cwd: workspace.root,
    });
    assert.equal(failed.aborted, true);
    assert.equal(failed.failedFiles, 1);
    assert.equal(failed.totalChunks, 0);

    // 首次失败时没有任何成功文件：meta 不应写入模型/维度（更不能写入指纹）
    let snapshot = readIndexSnapshot(workspace);
    assert.deepEqual(snapshot.files, []);
    assert.deepEqual(snapshot.chunks, []);
    assert.deepEqual(snapshot.vectorRowIds, []);
    assert.equal(snapshot.meta.model, undefined);
    assert.equal(snapshot.meta.dimension, undefined);
    assert.equal(snapshot.meta.config_fingerprint, undefined);

    // 只修正模型配置，不删除 .vec，直接重试应成功
    const fixedConfig: MbvecConfig = { ...badConfig, model: 'qwen-test-model' };
    const okEmbedder = new FakeEmbedder(8);
    const recovered = await indexProject({
      workspace,
      config: fixedConfig,
      embedder: okEmbedder,
      cwd: workspace.root,
    });
    assert.equal(recovered.aborted, false);
    assert.equal(recovered.failedFiles, 0);
    assert.equal(recovered.totalChunks, 3);
    assert.equal(recovered.newEmbeddings, 3);

    snapshot = readIndexSnapshot(workspace);
    assert.equal(snapshot.meta.model, 'qwen-test-model');
    assert.equal(snapshot.meta.dimension, '8');
    assert.equal(snapshot.meta.config_fingerprint, computeConfigFingerprint(fixedConfig));
    assert.deepEqual(
      snapshot.files.map((file) => file.path),
      ['doc.md'],
    );
    assert.equal(snapshot.chunks.length, 3);
    assert.equal(snapshot.vectorRowIds.length, 3);
  } finally {
    removeDir(workspace.root);
  }
});

test('回归：首次索引因维度不匹配失败后，修正维度会重建空向量表并直接成功', async () => {
  const badConfig = testConfig({ dimension: 8, model: 'model-a' });
  const workspace = setupWorkspace(badConfig);
  try {
    writeProjectFile(workspace.root, 'doc.md', APPLE_V1);
    // 配置写 8 维，但嵌入器实际返回 4 维：首次索引在写入任何文件前失败
    const wrongDimensionEmbedder = new FakeEmbedder(4);
    const failed = await indexProject({
      workspace,
      config: badConfig,
      embedder: wrongDimensionEmbedder,
      cwd: workspace.root,
    });
    assert.equal(failed.aborted, true);
    assert.equal(failed.failedFiles, 1);
    assert.ok(failed.errors.some((message) => /嵌入向量维度不一致/.test(message)));
    assert.equal(failed.totalChunks, 0);

    let snapshot = readIndexSnapshot(workspace);
    assert.deepEqual(snapshot.files, []);
    assert.deepEqual(snapshot.chunks, []);
    assert.equal(snapshot.meta.model, undefined);
    assert.equal(snapshot.meta.dimension, undefined);
    assert.equal(snapshot.meta.config_fingerprint, undefined);

    // 修正维度为 4：即使首次失败时已建过 float[8] 的空向量表，也应安全重建为 float[4]
    const fixedConfig: MbvecConfig = { ...badConfig, dimension: 4 };
    const okEmbedder = new FakeEmbedder(4);
    const recovered = await indexProject({
      workspace,
      config: fixedConfig,
      embedder: okEmbedder,
      cwd: workspace.root,
    });
    assert.equal(recovered.failedFiles, 0);
    assert.equal(recovered.totalChunks, 3);
    assert.equal(recovered.newEmbeddings, 3);

    snapshot = readIndexSnapshot(workspace);
    assert.equal(snapshot.meta.model, 'model-a');
    assert.equal(snapshot.meta.dimension, '4');
    assert.equal(snapshot.meta.config_fingerprint, computeConfigFingerprint(fixedConfig));
    assert.equal(snapshot.vectorRowIds.length, 3);

    // 用 4 维查询走一遍 KNN，证明 chunk_vectors 已按新维度重建并可正常检索
    const results = await searchProject({
      workspace,
      config: fixedConfig,
      embedder: new FakeEmbedder(4),
      query: '苹果',
      top: 3,
    });
    assert.equal(results.length, 3);
    assert.ok(results.every((result) => result.path === 'doc.md'));
  } finally {
    removeDir(workspace.root);
  }
});

test('回归：空项目修改模型/维度可直接覆盖空库 meta，不要求删除 .vec', async () => {
  const configA = testConfig({ dimension: 8, model: 'model-a' });
  const workspace = setupWorkspace(configA);
  try {
    const emptyEmbedder = new FakeEmbedder(8);
    const empty = await indexProject({ workspace, config: configA, embedder: emptyEmbedder, cwd: workspace.root });
    assert.equal(empty.totalChunks, 0);
    assert.equal(empty.failedFiles, 0);
    let snapshot = readIndexSnapshot(workspace);
    assert.equal(snapshot.meta.model, 'model-a');
    assert.equal(snapshot.meta.dimension, '8');
    assert.equal(snapshot.meta.config_fingerprint, computeConfigFingerprint(configA));

    // 空库（0 文件、0 块）上直接换模型与维度：应覆盖 meta/向量表，而不是报“与索引记录不一致”
    const configB: MbvecConfig = { ...configA, model: 'model-b', dimension: 4 };
    writeProjectFile(workspace.root, 'doc.md', APPLE_V1);
    const embedderB = new FakeEmbedder(4);
    const indexed = await indexProject({ workspace, config: configB, embedder: embedderB, cwd: workspace.root });
    assert.equal(indexed.failedFiles, 0);
    assert.equal(indexed.totalChunks, 3);
    assert.equal(indexed.newEmbeddings, 3);

    snapshot = readIndexSnapshot(workspace);
    assert.equal(snapshot.meta.model, 'model-b');
    assert.equal(snapshot.meta.dimension, '4');
    assert.equal(snapshot.meta.config_fingerprint, computeConfigFingerprint(configB));
    assert.deepEqual(
      snapshot.files.map((file) => file.path),
      ['doc.md'],
    );
  } finally {
    removeDir(workspace.root);
  }
});
