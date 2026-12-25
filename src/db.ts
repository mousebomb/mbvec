/**
 * SQLite / sqlite-vec 存储层。
 * 使用 Node 内置 node:sqlite 的 DatabaseSync，并加载 sqlite-vec 扩展提供 vec0 虚拟表。
 */

import { DatabaseSync } from 'node:sqlite';
import { getLoadablePath } from 'sqlite-vec';
import { blobToFloat32 } from './vector.ts';

/** 当前存储 schema 版本，写入 meta.schema_version。 */
export const SCHEMA_VERSION = 1;
/** 向量虚拟表名；rowid 与 chunks.id 一一对应。 */
export const VECTOR_TABLE = 'chunk_vectors';

/** 打开可写索引库：加载 sqlite-vec，开启外键、WAL 与忙等待。 */
export function openWritableDb(dbPath: string): DatabaseSync {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { allowExtension: true, enableForeignKeyConstraints: true });
    db.loadExtension(getLoadablePath());
    if (dbPath !== ':memory:') {
      db.exec('PRAGMA journal_mode = WAL;');
    }
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    return db;
  } catch (error) {
    try {
      db?.close();
    } catch {
      // 忽略关闭失败，保留原始错误
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`无法打开索引库 ${dbPath} 或加载 sqlite-vec：${message}`);
  }
}

/** 以只读方式打开索引库（检索与状态查询使用）。 */
export function openReadonlyDb(dbPath: string): DatabaseSync {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, {
      readOnly: true,
      allowExtension: true,
      enableForeignKeyConstraints: true,
      timeout: 5000,
    });
    db.loadExtension(getLoadablePath());
    return db;
  } catch (error) {
    try {
      db?.close();
    } catch {
      // 忽略关闭失败，保留原始错误
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`无法读取索引库 ${dbPath}：${message}`);
  }
}

/** 判断普通表/虚拟表是否存在。 */
export function tableExists(db: DatabaseSync, name: string): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { ok?: number } | undefined;
  return row?.ok === 1;
}

/**
 * 创建表与向量虚拟表（幂等）。
 * 新库才应调用；已有库的维度一致性由 meta 校验保证。
 */
export function ensureSchema(db: DatabaseSync, dimension: number): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS files (
      path TEXT PRIMARY KEY,
      mtime REAL NOT NULL,
      size INTEGER NOT NULL,
      hash TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
      chunk_index INTEGER NOT NULL,
      start_line INTEGER NOT NULL,
      end_line INTEGER NOT NULL,
      section_start INTEGER NOT NULL,
      section_end INTEGER NOT NULL,
      heading TEXT NOT NULL,
      content TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      UNIQUE(path, chunk_index)
    );
    CREATE INDEX IF NOT EXISTS idx_chunks_path ON chunks(path);
    CREATE INDEX IF NOT EXISTS idx_chunks_hash ON chunks(content_hash);
    CREATE VIRTUAL TABLE IF NOT EXISTS ${VECTOR_TABLE} USING vec0(
      embedding float[${dimension}] distance_metric=cosine
    );
  `);
}

/**
 * 彻底重置一个没有任何成功文件/块数据的空索引库，并按新维度重建 schema。
 * 用于安全覆盖首次失败遗留的空表/旧 meta，或空项目修改模型、维度后的直接重试。
 */
export function resetEmptyIndexDb(db: DatabaseSync, dimension: number): void {
  db.exec(`
    DROP TABLE IF EXISTS ${VECTOR_TABLE};
    DROP TABLE IF EXISTS chunks;
    DROP TABLE IF EXISTS files;
    DROP TABLE IF EXISTS meta;
  `);
  ensureSchema(db, dimension);
}

/**
 * 校验已有索引的 meta 与当前配置是否兼容。
 * - schema 版本不一致：需要重建；
 * - 模型或维度不一致：必须报错并提示删除 .vec 重建，绝不静默混用向量。
 */
export function assertMetaCompatible(
  meta: Record<string, string>,
  model: string,
  dimension: number,
): void {
  if (meta.schema_version !== undefined && meta.schema_version !== String(SCHEMA_VERSION)) {
    throw new Error(
      `索引 schema 版本不兼容（索引为 ${meta.schema_version}，当前程序需要 ${SCHEMA_VERSION}）。` +
        `请删除 .vec 目录后重新运行 mbvec init 与 mbvec index`,
    );
  }
  if (meta.model !== undefined && meta.model !== model) {
    throw new Error(
      `当前配置的模型「${model}」与索引记录的模型「${meta.model}」不一致，不能混用不同模型的向量。` +
        `请把 .vec/config.json 的 model 改回「${meta.model}」；若要更换模型，请删除 .vec 目录后重新 init 和 index`,
    );
  }
  if (meta.dimension !== undefined) {
    const indexedDimension = Number(meta.dimension);
    if (!Number.isInteger(indexedDimension) || indexedDimension !== dimension) {
      throw new Error(
        `当前配置的向量维度 ${dimension} 与索引记录的维度 ${meta.dimension} 不一致，不能混用不同维度的向量。` +
          `请把 .vec/config.json 的 dimension 改回 ${meta.dimension}；若要更换维度，请删除 .vec 目录后重新 init 和 index`,
      );
    }
  }
}

/** 读取全部 meta 键值；表不存在时返回空对象。 */
export function readMeta(db: DatabaseSync): Record<string, string> {
  if (!tableExists(db, 'meta')) return {};
  const rows = db.prepare('SELECT key, value FROM meta').all() as unknown as Array<{
    key: string;
    value: string;
  }>;
  const meta: Record<string, string> = {};
  for (const row of rows) meta[row.key] = row.value;
  return meta;
}

/** 写入单个 meta 键值。 */
export function setMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    'INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}

/** 在 IMMEDIATE 事务中执行同步回调；异常时回滚。 */
export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // 回滚失败时保留原始异常
    }
    throw error;
  }
}

/** 当前索引中的文件数/块数（meta 表缺失时返回 0）。 */
export function getFileCount(db: DatabaseSync): number {
  if (!tableExists(db, 'files')) return 0;
  const row = db.prepare('SELECT COUNT(*) AS count FROM files').get() as { count?: number | bigint } | undefined;
  return Number(row?.count ?? 0);
}

export function getChunkCount(db: DatabaseSync): number {
  if (!tableExists(db, 'chunks')) return 0;
  const row = db.prepare('SELECT COUNT(*) AS count FROM chunks').get() as { count?: number | bigint } | undefined;
  return Number(row?.count ?? 0);
}

/** 删除一个文件在索引中的向量、块和文件记录；返回被删除的块数。不自行开启事务。 */
export function deleteFileRows(db: DatabaseSync, relPath: string): number {
  if (!tableExists(db, 'chunks')) return 0;
  const rows = db.prepare('SELECT id FROM chunks WHERE path = ?').all(relPath) as unknown as Array<{
    id: number;
  }>;
  const deleteVector = db.prepare(`DELETE FROM ${VECTOR_TABLE} WHERE rowid = ?`);
  for (const row of rows) {
    // sqlite-vec 的 rowid 主键要求 INTEGER 绑定；node:sqlite 中必须用 BigInt 才能保持整数类型
    deleteVector.run(BigInt(row.id));
  }
  db.prepare('DELETE FROM files WHERE path = ?').run(relPath);
  return rows.length;
}

/** 查询指定内容哈希对应的已有向量（用于增量复用）。调用前需确保 chunks 表存在。 */
export function loadVectorsByHashes(
  db: DatabaseSync,
  hashes: string[],
  dimension: number,
): Map<string, Float32Array> {
  const result = new Map<string, Float32Array>();
  if (hashes.length === 0) return result;
  const unique = [...new Set(hashes)];

  // 分批查询，避免超过 SQLite 绑定参数数量上限
  for (let offset = 0; offset < unique.length; offset += 400) {
    const batch = unique.slice(offset, offset + 400);
    const placeholders = batch.map(() => '?').join(', ');
    const sql =
      `SELECT c.content_hash AS hash, v.embedding AS embedding ` +
      `FROM chunks c JOIN ${VECTOR_TABLE} v ON v.rowid = c.id ` +
      `WHERE c.content_hash IN (${placeholders})`;
    const rows = db.prepare(sql).all(...batch) as unknown as Array<{
      hash: string;
      embedding: unknown;
    }>;
    for (const row of rows) {
      if (result.has(row.hash)) continue;
      try {
        const vector = blobToFloat32(row.embedding, `内容哈希 ${row.hash} 的向量`);
        if (vector.length !== dimension) continue;
        result.set(row.hash, vector);
      } catch {
        // 损坏的旧向量直接跳过，后续会重新嵌入
      }
    }
  }
  return result;
}
