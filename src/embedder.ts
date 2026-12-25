/**
 * 嵌入调用抽象与 Ollama 客户端实现。
 * 索引与检索都依赖 Embedder 接口，测试可注入假实现，无需连接 Ollama。
 */

import type { MbvecConfig } from './types.ts';

export type EmbeddingErrorKind =
  | 'unreachable' // 无法连接 Ollama（未启动、地址错误等）
  | 'model_missing' // HTTP 404 或服务端明确返回模型不存在
  | 'timeout' // 请求超时
  | 'http' // 其他非 2xx 响应
  | 'invalid_response' // 响应不是合法 JSON 或结构不符合预期
  | 'dimension_mismatch'; // 返回向量维度与配置/索引不一致

/** 带分类的嵌入错误，便于索引器决定重试、继续还是中止。 */
export class EmbeddingError extends Error {
  readonly kind: EmbeddingErrorKind;

  constructor(kind: EmbeddingErrorKind, message: string) {
    super(message);
    this.name = 'EmbeddingError';
    this.kind = kind;
  }
}

/** 这些错误通常意味着后续文件也会失败，索引器应中止本轮并保留已提交部分。 */
export function isFatalEmbeddingError(error: unknown): boolean {
  if (!(error instanceof EmbeddingError)) return false;
  return (
    error.kind === 'unreachable' ||
    error.kind === 'model_missing' ||
    error.kind === 'timeout' ||
    error.kind === 'dimension_mismatch' ||
    error.kind === 'invalid_response'
  );
}

/** 嵌入器接口：批量返回与输入一一对应的向量（number[]）。 */
export interface Embedder {
  /** 输入若干文本，返回向量数组；实现内部负责分批、超时与重试。 */
  embed(texts: string[]): Promise<number[][]>;
}

export interface OllamaEmbedderOptions {
  /** 可注入的 fetch，用于测试网络行为；默认使用全局 fetch */
  fetchImpl?: typeof fetch;
  /** 第一次请求失败、即将重试时回调（CLI 用于写 stderr） */
  onRetry?: (message: string) => void;
}

type OllamaConfig = Pick<MbvecConfig, 'ollamaUrl' | 'model' | 'dimension' | 'batchSize' | 'timeoutMs'>;

function isTimeoutError(error: unknown): boolean {
  if (error instanceof Error) {
    return error.name === 'TimeoutError' || error.name === 'AbortError';
  }
  return false;
}

/** 尽量从底层 cause 中提取可读原因（如 ECONNREFUSED）。 */
function describeNetworkError(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message) {
      return `${error.message}（${cause.message}）`;
    }
    return error.message;
  }
  return String(error);
}

/** 从 Ollama 错误响应中提取 error 字段，取不到则截断原文。 */
function extractServerError(bodyText: string): string {
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (typeof parsed === 'object' && parsed !== null && 'error' in parsed) {
      const message = (parsed as { error?: unknown }).error;
      if (typeof message === 'string' && message.trim()) return message.trim();
    }
  } catch {
    // 非 JSON 响应，直接使用截断后的原文
  }
  const trimmed = bodyText.trim();
  return trimmed.length > 300 ? `${trimmed.slice(0, 300)}…` : trimmed;
}

/**
 * 校验并转换嵌入矩阵：
 * - 数量必须与输入条数一致；
 * - 每条向量必须是有限数字数组，且维度等于 expectedDimension。
 */
export function validateEmbeddings(
  raw: unknown,
  expectedCount: number,
  expectedDimension: number,
  source = '嵌入服务',
): Float32Array[] {
  if (!Array.isArray(raw) || raw.length !== expectedCount) {
    const actual = Array.isArray(raw) ? raw.length : typeof raw;
    throw new EmbeddingError(
      'invalid_response',
      `${source} 响应格式异常：期望 ${expectedCount} 条向量，实际为 ${actual}。请检查 Ollama 版本与 .vec/config.json`,
    );
  }
  const vectors: Float32Array[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!Array.isArray(item)) {
      throw new EmbeddingError(
        'invalid_response',
        `${source} 响应格式异常：第 ${i + 1} 条向量不是数组。请检查 Ollama 版本与 .vec/config.json`,
      );
    }
    if (item.length !== expectedDimension) {
      throw new EmbeddingError(
        'dimension_mismatch',
        `嵌入向量维度不一致：期望 ${expectedDimension} 维，实际 ${item.length} 维。` +
          `请确认 .vec/config.json 中的 model 与 dimension 是否匹配当前模型；` +
          `如需更换模型或维度，请删除 .vec 目录后重新 init 和 index`,
      );
    }
    const vector = new Float32Array(item.length);
    for (let j = 0; j < item.length; j++) {
      const value = item[j];
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new EmbeddingError(
          'invalid_response',
          `${source} 响应格式异常：第 ${i + 1} 条向量包含非有限数值。请检查 Ollama 服务状态`,
        );
      }
      vector[j] = value;
    }
    vectors.push(vector);
  }
  return vectors;
}

/**
 * Ollama /api/embed 客户端：
 * - 按 batchSize 分批（默认 16 块/请求）；
 * - 每批超时 timeoutMs（默认 120s），失败后重试 1 次并通过 onRetry 输出明确提示；
 * - 区分“连不上 Ollama”和“模型不存在（404）”，错误信息带修复提示。
 */
export class OllamaEmbedder implements Embedder {
  private readonly ollamaUrl: string;
  private readonly model: string;
  private readonly dimension: number;
  private readonly batchSize: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly onRetry?: (message: string) => void;

  constructor(config: OllamaConfig, options: OllamaEmbedderOptions = {}) {
    this.ollamaUrl = config.ollamaUrl.replace(/\/+$/, '');
    this.model = config.model;
    this.dimension = config.dimension;
    this.batchSize = config.batchSize;
    this.timeoutMs = config.timeoutMs;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.onRetry = options.onRetry;
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const result: number[][] = [];
    for (let offset = 0; offset < texts.length; offset += this.batchSize) {
      const batch = texts.slice(offset, offset + this.batchSize);
      const embeddings = await this.requestBatch(batch);
      result.push(...embeddings);
    }
    return result;
  }

  /** 发送单批请求，失败重试一次后抛出带分类的 EmbeddingError。 */
  private async requestBatch(batch: string[]): Promise<number[][]> {
    const url = `${this.ollamaUrl}/api/embed`;
    const payload = JSON.stringify({ model: this.model, input: batch });
    let lastError: EmbeddingError | null = null;

    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        return await this.doRequest(url, payload, batch.length);
      } catch (error) {
        const embeddingError =
          error instanceof EmbeddingError
            ? error
            : new EmbeddingError('invalid_response', `调用 Ollama 时发生未知错误：${String(error)}`);
        lastError = embeddingError;
        if (attempt === 1) {
          this.onRetry?.(`[mbvec] 嵌入请求失败，准备重试 1 次：${embeddingError.message}`);
        }
      }
    }
    throw lastError ?? new EmbeddingError('http', '调用 Ollama 失败，且未获得具体错误信息');
  }

  private async doRequest(url: string, payload: string, batchCount: number): Promise<number[][]> {
    let response: Response;
    let bodyText: string;
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      bodyText = await response.text();
    } catch (error) {
      if (isTimeoutError(error)) {
        throw new EmbeddingError(
          'timeout',
          `调用 Ollama 超时（超过 ${this.timeoutMs} 毫秒，地址 ${url}）。` +
            `请检查 Ollama 是否卡住或繁忙，也可调大 .vec/config.json 中的 timeoutMs`,
        );
      }
      throw new EmbeddingError(
        'unreachable',
        `无法连接 Ollama（${url}）：${describeNetworkError(error)}。` +
          `请确认 Ollama 已启动（可运行 ollama serve），并检查 .vec/config.json 中的 ollamaUrl`,
      );
    }

    if (!response.ok) {
      const serverMessage = extractServerError(bodyText);
      if (response.status === 404) {
        throw new EmbeddingError(
          'model_missing',
          `Ollama 中不存在模型「${this.model}」（HTTP 404）：${serverMessage}。` +
            `请先运行 ollama pull ${this.model}，或修改 .vec/config.json 中的 model`,
        );
      }
      // 某些 Ollama 版本在模型缺失时返回 400 并附带 not found / try pulling 提示
      if (response.status < 500 && /not found|try pulling/i.test(bodyText) && /model/i.test(bodyText)) {
        throw new EmbeddingError(
          'model_missing',
          `Ollama 中不存在模型「${this.model}」（HTTP ${response.status}）：${serverMessage}。` +
            `请先运行 ollama pull ${this.model}，或修改 .vec/config.json 中的 model`,
        );
      }
      throw new EmbeddingError(
        'http',
        `调用 Ollama 失败（HTTP ${response.status}，地址 ${url}）：${serverMessage || '无响应内容'}`,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      throw new EmbeddingError(
        'invalid_response',
        `Ollama 返回的不是合法 JSON（地址 ${url}）。请确认 ollamaUrl 指向 Ollama 服务根地址`,
      );
    }
    const embeddings =
      typeof parsed === 'object' && parsed !== null
        ? (parsed as { embeddings?: unknown }).embeddings
        : undefined;
    // 先校验数量与数字合法性；维度在此时一并校验，尽早暴露模型/配置不匹配
    const vectors = validateEmbeddings(embeddings, batchCount, this.dimension, 'Ollama');
    return vectors.map((vector) => Array.from(vector));
  }
}
