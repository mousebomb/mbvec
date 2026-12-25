/**
 * 增量索引器：扫描文件 → 判断变更 → 重新分块 → 复用/新增向量 → 按文件事务写入。
 *
 * 一致性策略：
 * - 只有向量全部获取成功后，才在一个事务内替换该文件的 files/chunks/向量；
 * - 嵌入失败时不改动该文件原有记录，因此不会留下“文件已更新但块不全”的半成品；
 * - 每个文件独立提交，前面成功的文件不受后续失败影响，下一次 index 可继续补齐；
 * - 扫描错误（EACCES/EIO 等）只让本轮失败并保护对应范围不清理，不破坏旧索引；
 * - 空库不提前锁定模型/维度，基础 meta 与首个成功文件同事务写入；全局配置指纹只在
 *   全项目范围且本轮完整成功时更新，局部索引绝不提前确认指纹。
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { chunkFile } from './chunker.ts';
import { computeConfigFingerprint } from './config.ts';
import {
  assertMetaCompatible,
  deleteFileRows,
  ensureSchema,
  getChunkCount,
  getFileCount,
  loadVectorsByHashes,
  openWritableDb,
  readMeta,
  resetEmptyIndexDb,
  SCHEMA_VERSION,
  setMeta,
  VECTOR_TABLE,
  withTransaction,
} from './db.ts';
import { discoverFiles, isPathInScope } from './discovery.ts';
import { isFatalEmbeddingError, validateEmbeddings, type Embedder } from './embedder.ts';
import type { IndexSummary, MbvecConfig, RawChunk, Workspace } from './types.ts';
import { float32ToBlob } from './vector.ts';

export interface IndexProjectOptions {
  workspace: Workspace;
  config: MbvecConfig;
  /** 真实 Ollama 客户端或测试用假 Embedder */
  embedder: Embedder;
  /** 用户运行命令时所在目录，用于解析 targets 中的相对路径 */
  cwd: string;
  /** 显式指定的子路径/文件（相对 cwd 或绝对路径）；不传则扫描整个工作区 */
  targets?: string[];
}

interface IndexedDraft extends RawChunk {
  contentHash: string;
}

interface ExistingFileRow {
  mtime: number;
  size: number;
  hash: string;
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 执行一次增量索引，返回摘要。
 * 不直接写 stdout/stderr，由 CLI 决定输出方式。
 */
export async function indexProject(options: IndexProjectOptions): Promise<IndexSummary> {
  const { workspace, config, embedder, cwd, targets } = options;
  const rootAbs = workspace.root;
  const dbPath = path.join(workspace.vecDir, 'index.db');
  const summary: IndexSummary = {
    scannedFiles: 0,
    changedFiles: 0,
    deletedFiles: 0,
    deletedChunks: 0,
    totalChunks: 0,
    newEmbeddings: 0,
    reusedEmbeddings: 0,
    failedFiles: 0,
    failedChunks: 0,
    skippedFiles: 0,
    scanErrors: [],
    aborted: false,
    errors: [],
  };

  // 目标路径解析与发现放在打开数据库之前：路径非法、符号链接越界或 .gitignore 读取失败时
  // 直接抛出错误，不产生任何写入，也不会触发清理
  const targetAbs =
    targets && targets.length > 0 ? targets.map((target) => path.resolve(cwd, target)) : [rootAbs];
  const discovery = discoverFiles(rootAbs, targetAbs, config.includeExts);
  const files = discovery.files;
  const scopeRules = discovery.scopeRules;
  const protectedRules = discovery.protectedRules;
  summary.scannedFiles = files.length;
  summary.scanErrors.push(...discovery.errors);

  const db = openWritableDb(dbPath);
  try {
    const preMeta = readMeta(db);
    const existingFileCount = getFileCount(db);
    const existingChunkCount = getChunkCount(db);
    // 只有已经成功写入过文件/块数据时，模型与维度才构成不可混用的锁定条件
    const hasData = existingFileCount > 0 || existingChunkCount > 0;

    if (hasData) {
      if (preMeta.model === undefined || preMeta.dimension === undefined) {
        throw new Error('索引元数据不完整（缺少模型或维度信息）。请删除 .vec 目录后重新 init 和 index');
      }
      // 已有数据先校验兼容性，避免在模型/维度不匹配时写入任何内容
      assertMetaCompatible(preMeta, config.model, config.dimension);
      ensureSchema(db, config.dimension);
    } else {
      // 空库（含首次索引失败后遗留的空表、空项目改过配置的 meta）：安全按当前配置重建，
      // 避免首次失败的错误模型/维度锁死后续修正；旧向量表维度也一并纠正
      resetEmptyIndexDb(db, config.dimension);
    }

    const meta = readMeta(db);
    let baseMetaCommitted =
      meta.schema_version !== undefined && meta.model !== undefined && meta.dimension !== undefined;
    const fingerprint = computeConfigFingerprint(config);
    const needFingerprintUpdate = meta.config_fingerprint !== fingerprint;
    // 指纹缺失或变化（包括空库重建/首次建库）时全部文件重新分块，向量按内容哈希复用
    const forceAll = needFingerprintUpdate;

    const selectFile = db.prepare('SELECT mtime, size, hash FROM files WHERE path = ?');
    const insertFile = db.prepare('INSERT INTO files(path, mtime, size, hash) VALUES (?, ?, ?, ?)');
    const insertChunk = db.prepare(
      `INSERT INTO chunks(path, chunk_index, start_line, end_line, section_start, section_end, heading, content, content_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertVector = db.prepare(`INSERT INTO ${VECTOR_TABLE}(rowid, embedding) VALUES (?, ?)`);

    // 已确认保留/更新的文件路径；清理阶段只删除“扫描范围内且不在 seen 中”的旧记录
    const seen = new Set<string>();

    for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
      const file = files[fileIndex]!;
      const relPath = file.relPath;

      const existing = selectFile.get(relPath) as unknown as ExistingFileRow | undefined;
      // 快路径：mtime 与 size 均未变化时跳过读取与分块
      if (!forceAll && existing && existing.mtime === file.mtimeMs && existing.size === file.size) {
        seen.add(relPath);
        continue;
      }

      // 超过大小上限：不读取。若此前有旧索引，不加入 seen，由清理阶段移除
      if (file.size > config.maxFileBytes) {
        summary.skippedFiles++;
        continue;
      }

      let buffer: Buffer;
      try {
        buffer = readFileSync(file.absPath);
      } catch (error) {
        // 读取失败时保留旧索引，下次可重试
        seen.add(relPath);
        summary.failedFiles++;
        summary.errors.push(`${relPath}: 读取文件失败：${errorMessage(error)}`);
        continue;
      }

      // 读取期间文件可能增长或变成二进制；统一按实际读取结果判断
      if (buffer.length > config.maxFileBytes || buffer.includes(0)) {
        summary.skippedFiles++;
        continue;
      }

      summary.changedFiles++;
      seen.add(relPath);

      const text = buffer.toString('utf8');
      const fileHash = sha256Hex(buffer);
      const drafts: IndexedDraft[] = chunkFile(relPath, text, {
        maxChunkChars: config.maxChunkChars,
        chunkOverlap: config.chunkOverlap,
      }).map((chunk) => ({ ...chunk, contentHash: sha256Hex(chunk.content) }));

      // 1) 按内容哈希查找已有向量（本文件旧块或其他文件中的同内容块）
      const hashList = [...new Set(drafts.map((draft) => draft.contentHash))];
      const reusableVectors = loadVectorsByHashes(db, hashList, config.dimension);

      // 2) 收集缺失哈希：同一文件内重复内容也只请求一次嵌入
      const missingTextByHash = new Map<string, string>();
      for (const draft of drafts) {
        if (!reusableVectors.has(draft.contentHash) && !missingTextByHash.has(draft.contentHash)) {
          missingTextByHash.set(draft.contentHash, draft.content);
        }
      }

      const newVectors = new Map<string, Float32Array>();
      if (missingTextByHash.size > 0) {
        try {
          // 必须在任何数据库写入之前完成嵌入；失败则本文件状态完全不变
          const raw = await embedder.embed([...missingTextByHash.values()]);
          const vectors = validateEmbeddings(raw, missingTextByHash.size, config.dimension, '嵌入器');
          let vectorIndex = 0;
          for (const hash of missingTextByHash.keys()) {
            newVectors.set(hash, vectors[vectorIndex++]!);
          }
        } catch (error) {
          seen.add(relPath);
          summary.failedFiles++;
          summary.failedChunks += missingTextByHash.size;
          summary.errors.push(`${relPath}: ${errorMessage(error)}`);
          if (isFatalEmbeddingError(error)) {
            // 连接失败、模型缺失、超时或维度不一致：后续文件大概率同样失败，中止本轮
            summary.aborted = true;
            // 尚未处理的已发现文件全部视为保留，避免清理阶段误删它们的旧索引
            for (let j = fileIndex + 1; j < files.length; j++) {
              seen.add(files[j]!.relPath);
            }
            break;
          }
          continue;
        }
      }

      const reusedForFile = drafts.length - missingTextByHash.size;
      const newForFile = missingTextByHash.size;

      // 3) 事务内替换该文件：先删旧向量/旧文件记录（级联删旧块），再写新记录与向量。
      //    首次成功写入文件时，meta 的 schema/模型/维度与文件数据在同一事务提交，
      //    这样在此之前的任何失败都不会把错误的模型或维度锁定到 meta 中。
      const writeBaseMetaInTx = !baseMetaCommitted;
      try {
        withTransaction(db, () => {
          if (writeBaseMetaInTx) {
            setMeta(db, 'schema_version', String(SCHEMA_VERSION));
            setMeta(db, 'model', config.model);
            setMeta(db, 'dimension', String(config.dimension));
          }
          deleteFileRows(db, relPath);
          insertFile.run(relPath, file.mtimeMs, buffer.length, fileHash);
          for (let chunkIndex = 0; chunkIndex < drafts.length; chunkIndex++) {
            const draft = drafts[chunkIndex]!;
            const result = insertChunk.run(
              relPath,
              chunkIndex,
              draft.startLine,
              draft.endLine,
              draft.sectionStart,
              draft.sectionEnd,
              draft.heading,
              draft.content,
              draft.contentHash,
            );
            const vector = reusableVectors.get(draft.contentHash) ?? newVectors.get(draft.contentHash);
            if (!vector) {
              throw new Error(`内部错误：块 ${chunkIndex} 缺少向量`);
            }
            const rowId = Number(result.lastInsertRowid);
            insertVector.run(BigInt(rowId), float32ToBlob(vector));
          }
        });
      } catch (error) {
        // 事务已回滚，原索引保持不变；数据库写入失败通常是持续性问题，中止本轮
        seen.add(relPath);
        summary.failedFiles++;
        summary.failedChunks += drafts.length;
        summary.errors.push(`${relPath}: 写入索引失败：${errorMessage(error)}`);
        summary.aborted = true;
        for (let j = fileIndex + 1; j < files.length; j++) {
          seen.add(files[j]!.relPath);
        }
        break;
      }

      if (writeBaseMetaInTx) {
        baseMetaCommitted = true;
      }
      summary.reusedEmbeddings += reusedForFile;
      summary.newEmbeddings += newForFile;
    }

    // 4) 清理：仅针对本次扫描目标范围内、不在 seen 中、且不处于扫描错误保护范围内的旧记录。
    //    目录/文件因 EACCES/EIO 等无法确认状态时保留旧索引；`index 子目录` 不误删范围外数据。
    const indexedPaths = db.prepare('SELECT path FROM files').all() as unknown as Array<{ path: string }>;
    for (const row of indexedPaths) {
      if (!isPathInScope(row.path, scopeRules)) continue;
      if (isPathInScope(row.path, protectedRules)) continue;
      if (seen.has(row.path)) continue;
      const removedChunks = withTransaction(db, () => deleteFileRows(db, row.path));
      summary.deletedFiles++;
      summary.deletedChunks += removedChunks;
    }

    // 5) 只有“全项目范围”且本轮完整成功（无中止、无文件失败、无扫描错误）时，
    //    才确认全局配置指纹。局部索引（如 index docs）绝不更新全局指纹，
    //    这样指纹变化后下次全量索引仍会 forceAll，补齐范围外文件的分块。
    const fullScope = scopeRules.some((rule) => rule.kind === 'all');
    const completeSuccess =
      !summary.aborted && summary.failedFiles === 0 && summary.scanErrors.length === 0;
    if (fullScope && completeSuccess && (needFingerprintUpdate || !baseMetaCommitted)) {
      const writeBaseMeta = !baseMetaCommitted;
      withTransaction(db, () => {
        if (writeBaseMeta) {
          setMeta(db, 'schema_version', String(SCHEMA_VERSION));
          setMeta(db, 'model', config.model);
          setMeta(db, 'dimension', String(config.dimension));
        }
        if (needFingerprintUpdate) {
          setMeta(db, 'config_fingerprint', fingerprint);
        }
      });
      baseMetaCommitted = true;
    }

    summary.totalChunks = getChunkCount(db);
    return summary;
  } finally {
    db.close();
  }
}
