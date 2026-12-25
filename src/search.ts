/**
 * 语义检索：用同一模型嵌入查询，再用 sqlite-vec 余弦 KNN 取 top N。
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  assertMetaCompatible,
  getChunkCount,
  openReadonlyDb,
  readMeta,
  SCHEMA_VERSION,
  tableExists,
  VECTOR_TABLE,
} from './db.ts';
import { validateEmbeddings, type Embedder } from './embedder.ts';
import type { MbvecConfig, SearchResult, Workspace } from './types.ts';
import { float32ToBlob } from './vector.ts';

export interface SearchProjectOptions {
  workspace: Workspace;
  config: MbvecConfig;
  embedder: Embedder;
  query: string;
  /** 返回条数上限，默认 8 */
  top?: number;
}

/** 把块内容压成单行片段，按 Unicode 码点截断到约 maxChars 字。 */
export function makeSnippet(content: string, maxChars = 200): string {
  const flat = content.replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  if (chars.length <= maxChars) return flat;
  return `${chars.slice(0, maxChars).join('')}…`;
}

interface KnnRow {
  id: number;
  distance: number;
  path: string;
  chunk_index: number;
  start_line: number;
  end_line: number;
  section_start: number;
  section_end: number;
  heading: string;
  content: string;
}

/**
 * 执行检索。索引不存在、索引为空、模型/维度不一致或 Ollama 异常时抛出中文错误。
 */
export async function searchProject(options: SearchProjectOptions): Promise<SearchResult[]> {
  const { workspace, config, embedder } = options;
  const top = options.top ?? 8;
  if (!Number.isInteger(top) || top < 1) {
    throw new Error(`--top 必须是大于 0 的整数，实际为：${String(options.top)}`);
  }
  const query = options.query.trim();
  if (!query) {
    throw new Error('查询内容不能为空');
  }

  const dbPath = path.join(workspace.vecDir, 'index.db');
  if (!existsSync(dbPath)) {
    throw new Error(`尚未建立索引（找不到 ${dbPath}）。请先运行 mbvec index`);
  }

  const db = openReadonlyDb(dbPath);
  try {
    const meta = readMeta(db);
    if (!meta.schema_version && !meta.model && !meta.dimension) {
      throw new Error('索引尚未建立或已损坏（缺少元数据）。请先运行 mbvec index；若仍失败，请删除 .vec 目录后重新 init 和 index');
    }
    if (meta.schema_version !== String(SCHEMA_VERSION)) {
      throw new Error(
        `索引 schema 版本不兼容或元数据不完整（索引为 ${meta.schema_version ?? '缺失'}，当前程序需要 ${SCHEMA_VERSION}）。` +
          `请删除 .vec 目录后重新 init 和 index`,
      );
    }
    if (!meta.model || !meta.dimension) {
      throw new Error('索引元数据不完整（缺少模型或维度信息）。请删除 .vec 目录后重新 init 和 index');
    }
    // 模型/维度不一致时在调用 Ollama 之前就报错，绝不混用不同向量空间
    assertMetaCompatible(meta, config.model, config.dimension);
    if (!tableExists(db, 'chunks') || !tableExists(db, VECTOR_TABLE)) {
      throw new Error('索引表不完整。请删除 .vec 目录后重新 init 和 index');
    }
    if (getChunkCount(db) === 0) {
      throw new Error('索引为空（0 个块）。请先运行 mbvec index，或检查 .gitignore 与 includeExts 是否把所有文件都排除了');
    }
    const dimension = Number(meta.dimension);

    // 查询文本与文档使用同一个模型和相同维度
    const raw = await embedder.embed([query]);
    const queryVector = validateEmbeddings(raw, 1, dimension, '嵌入器')[0]!;

    // 子查询先在 vec0 上执行 KNN，再回表关联块信息；分数由距离换算为余弦相似度
    const knnSql = `
      SELECT v.rowid AS id, v.distance AS distance,
             c.path AS path, c.chunk_index AS chunk_index,
             c.start_line AS start_line, c.end_line AS end_line,
             c.section_start AS section_start, c.section_end AS section_end,
             c.heading AS heading, c.content AS content
      FROM (
        SELECT rowid, distance FROM ${VECTOR_TABLE}
        WHERE embedding MATCH ? AND k = ?
      ) v
      JOIN chunks c ON c.id = v.rowid
      ORDER BY v.distance ASC, c.path ASC, c.chunk_index ASC
    `;
    const rows = db.prepare(knnSql).all(float32ToBlob(queryVector), top) as unknown as KnnRow[];

    const results: SearchResult[] = [];
    for (const row of rows) {
      if (typeof row.distance !== 'number' || !Number.isFinite(row.distance)) continue;
      // sqlite-vec 的 cosine 距离为 1 - 余弦相似度
      const score = Number((1 - row.distance).toFixed(6));
      results.push({
        path: row.path,
        startLine: row.start_line,
        endLine: row.end_line,
        sectionStart: row.section_start,
        sectionEnd: row.section_end,
        heading: row.heading,
        score,
        snippet: makeSnippet(row.content, 200),
      });
    }
    return results;
  } finally {
    db.close();
  }
}
