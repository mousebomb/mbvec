/**
 * mbvec 的共享类型定义。
 * 所有字段命名保持稳定，便于配置、索引、检索和测试模块复用。
 */

/** `.vec/config.json` 的完整配置结构（缺省字段会在加载时补齐）。 */
export interface MbvecConfig {
  /** Ollama 服务地址，例如 http://127.0.0.1:11434 */
  ollamaUrl: string;
  /** 嵌入模型名，例如 qwen3-embedding:0.6b */
  model: string;
  /** 向量维度，必须与模型输出一致；默认 1024 */
  dimension: number;
  /** 单次请求 Ollama 的块数，默认 16 */
  batchSize: number;
  /** 单批请求超时时间（毫秒），默认 120000 */
  timeoutMs: number;
  /** 单个文件大小上限（字节），默认 1MB */
  maxFileBytes: number;
  /** 单个块的正文长度上限（字符数），默认 800 */
  maxChunkChars: number;
  /** 相邻块重叠长度（字符数），默认 80 */
  chunkOverlap: number;
  /** 允许索引的扩展名列表（小写、带点） */
  includeExts: string[];
}

/** 工作区定位结果：项目根与 `.vec` 目录。 */
export interface Workspace {
  /** 项目根目录绝对路径 */
  root: string;
  /** `.vec` 目录绝对路径 */
  vecDir: string;
}

/** 分块器产出的一块原始分块，尚未写入数据库。 */
export interface RawChunk {
  /** 块内容对应的起始源码行（1-based） */
  startLine: number;
  /** 块内容对应的结束源码行（1-based） */
  endLine: number;
  /** 所属小节的起始行（Markdown 为标题行，纯文本为 1） */
  sectionStart: number;
  /** 所属小节的结束行（Markdown 为下一同级/更高级标题前一行） */
  sectionEnd: number;
  /** 标题路径，如 `安装 > 快速开始`；无标题时为空字符串 */
  heading: string;
  /** 用于嵌入和展示的完整块文本（Markdown 已前置标题路径） */
  content: string;
}

/** 检索结果（`--json` 输出与内部复用）。 */
export interface SearchResult {
  /** 相对项目根目录的路径（POSIX 分隔符） */
  path: string;
  startLine: number;
  endLine: number;
  sectionStart: number;
  sectionEnd: number;
  heading: string;
  /** 余弦相似度，越大越相关 */
  score: number;
  /** 约 200 字的内容片段 */
  snippet: string;
}

/** 一次增量索引的摘要。 */
export interface IndexSummary {
  /** 扫描到、符合扩展名且未被忽略的文件数 */
  scannedFiles: number;
  /** 因新增、mtime/size 变化或分块配置变化而重新处理的文件数 */
  changedFiles: number;
  /** 从索引中移除的文件数（源文件已删除或不再可索引） */
  deletedFiles: number;
  /** 随移除文件一并删除的块数 */
  deletedChunks: number;
  /** 当前索引中的总块数 */
  totalChunks: number;
  /** 本次新请求嵌入模型计算的不同内容数 */
  newEmbeddings: number;
  /** 本次复用已有向量的块数（含同文件、跨文件与同内容去重） */
  reusedEmbeddings: number;
  /** 处理失败的文件数 */
  failedFiles: number;
  /** 处理失败、未写入索引的块数（按待新增嵌入块计） */
  failedChunks: number;
  /** 因非文本（含 NUL）或超过大小限制而跳过的文件数 */
  skippedFiles: number;
  /** 扫描阶段的非“不存在”错误（如目录不可读）；非空时本轮失败且相关范围禁止清理 */
  scanErrors: string[];
  /** 是否因连接失败/模型缺失/超时等致命错误提前中止 */
  aborted: boolean;
  /** 错误明细，每条形如 `路径: 错误信息` */
  errors: string[];
}
