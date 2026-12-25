/**
 * 索引状态查询：读取配置与 meta/计数，不修改任何数据。
 */

import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { computeConfigFingerprint } from './config.ts';
import { getChunkCount, getFileCount, openReadonlyDb, readMeta, SCHEMA_VERSION, tableExists } from './db.ts';
import type { MbvecConfig, Workspace } from './types.ts';

export interface StatusInfo {
  root: string;
  vecDir: string;
  dbPath: string;
  dbExists: boolean;
  /** 是否已有可用的索引元数据 */
  indexed: boolean;
  /** 索引文件占用字节数（index.db + WAL） */
  indexSizeBytes: number;
  dbSizeBytes: number;
  walSizeBytes: number;
  files: number;
  chunks: number;
  /** 当前配置的模型与维度 */
  model: string;
  dimension: number;
  /** 索引 meta 中记录的模型与维度（未建索引时为 null） */
  indexedModel: string | null;
  indexedDimension: number | null;
  /** 当前配置与索引记录是否一致（未建索引时视为 true） */
  compatible: boolean;
  /** 分块相关配置指纹是否与索引记录一致（未建索引时为 null） */
  configFingerprintMatched: boolean | null;
  config: MbvecConfig;
}

function safeSize(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

/** 汇总工作区状态。 */
export function getStatus(workspace: Workspace, config: MbvecConfig): StatusInfo {
  const dbPath = path.join(workspace.vecDir, 'index.db');
  const dbExists = existsSync(dbPath);
  const dbSizeBytes = dbExists ? safeSize(dbPath) : 0;
  const walSizeBytes = dbExists ? safeSize(`${dbPath}-wal`) : 0;

  const info: StatusInfo = {
    root: workspace.root,
    vecDir: workspace.vecDir,
    dbPath,
    dbExists,
    indexed: false,
    indexSizeBytes: dbSizeBytes + walSizeBytes,
    dbSizeBytes,
    walSizeBytes,
    files: 0,
    chunks: 0,
    model: config.model,
    dimension: config.dimension,
    indexedModel: null,
    indexedDimension: null,
    compatible: true,
    configFingerprintMatched: null,
    config,
  };

  if (!dbExists) return info;

  const db = openReadonlyDb(dbPath);
  try {
    const meta = readMeta(db);
    const indexedModel = meta.model ?? null;
    const parsedDimension = meta.dimension !== undefined ? Number(meta.dimension) : null;
    const indexedDimension = parsedDimension !== null && Number.isInteger(parsedDimension) ? parsedDimension : null;
    const hasSchemaVersion = meta.schema_version !== undefined;
    const schemaOk = hasSchemaVersion && meta.schema_version === String(SCHEMA_VERSION);

    info.indexedModel = indexedModel;
    info.indexedDimension = indexedDimension;
    // 只有 schema、模型、维度与分块指纹都齐全，才算完成过一次索引（中止的首次索引不算）
    const hasConfigFingerprint =
      typeof meta.config_fingerprint === 'string' && meta.config_fingerprint.length > 0;
    info.indexed =
      hasSchemaVersion && indexedModel !== null && indexedDimension !== null && hasConfigFingerprint;
    info.compatible =
      (!hasSchemaVersion || schemaOk) &&
      (indexedModel === null || indexedModel === config.model) &&
      (indexedDimension === null || indexedDimension === config.dimension);
    info.configFingerprintMatched = info.indexed
      ? meta.config_fingerprint === computeConfigFingerprint(config)
      : null;

    if (tableExists(db, 'files')) info.files = getFileCount(db);
    if (tableExists(db, 'chunks')) info.chunks = getChunkCount(db);
    return info;
  } finally {
    db.close();
  }
}
