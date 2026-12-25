/**
 * Ollama 嵌入客户端测试：用假 fetch 验证分批、重试、超时及错误分类，不访问网络。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EmbeddingError, OllamaEmbedder } from '../src/embedder.ts';
import type { MbvecConfig } from '../src/types.ts';
import { testConfig } from './helpers.ts';

function baseConfig(overrides: Partial<MbvecConfig> = {}): MbvecConfig {
  return testConfig({
    dimension: 2,
    batchSize: 2,
    timeoutMs: 1000,
    model: 'test-model',
    ollamaUrl: 'http://127.0.0.1:11434/',
    ...overrides,
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('OllamaEmbedder：按 batchSize 分批，失败重试一次并经 onRetry 提示', async () => {
  const requests: Array<{ url: string; body: { model: string; input: string[] } }> = [];
  const retries: string[] = [];
  let failOnce = true;

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string; input: string[] };
    requests.push({ url: String(input), body });
    if (failOnce) {
      failOnce = false;
      return jsonResponse({ error: 'temporary overload' }, 500);
    }
    return jsonResponse({ embeddings: body.input.map((text) => [text.length, 1.5]) });
  }) as typeof fetch;

  const embedder = new OllamaEmbedder(baseConfig(), { fetchImpl, onRetry: (message) => retries.push(message) });
  const vectors = await embedder.embed(['ab', 'cde', 'f']);

  // 第一批 (2 条) 失败后重试成功，第二批 (1 条) 一次成功：共 3 次 HTTP 请求
  assert.equal(requests.length, 3);
  assert.deepEqual(
    requests.map((request) => request.body.input.length),
    [2, 2, 1],
  );
  for (const request of requests) {
    assert.equal(request.url, 'http://127.0.0.1:11434/api/embed');
    assert.equal(request.body.model, 'test-model');
  }
  assert.equal(retries.length, 1);
  assert.match(retries[0]!, /重试/);
  assert.match(retries[0]!, /HTTP 500/);
  assert.match(retries[0]!, /temporary overload/);
  assert.deepEqual(vectors, [
    [2, 1.5],
    [3, 1.5],
    [1, 1.5],
  ]);

  // 空输入不发起请求
  const before = requests.length;
  assert.deepEqual(await embedder.embed([]), []);
  assert.equal(requests.length, before);
});

test('OllamaEmbedder：Ollama 未启动时给出连接失败提示，并重试一次', async () => {
  let calls = 0;
  const retries: string[] = [];
  const fetchImpl = (async () => {
    calls++;
    const error = new TypeError('fetch failed');
    (error as Error & { cause?: unknown }).cause = new Error('connect ECONNREFUSED 127.0.0.1:11434');
    throw error;
  }) as typeof fetch;

  const embedder = new OllamaEmbedder(baseConfig({ model: 'qwen3-embedding:0.6b' }), {
    fetchImpl,
    onRetry: (message) => retries.push(message),
  });

  await assert.rejects(embedder.embed(['测试文本']), (error: unknown) => {
    assert.ok(error instanceof EmbeddingError);
    assert.equal(error.kind, 'unreachable');
    assert.match(error.message, /无法连接 Ollama/);
    assert.match(error.message, /ECONNREFUSED/);
    assert.match(error.message, /ollama serve/);
    assert.match(error.message, /ollamaUrl/);
    assert.doesNotMatch(error.message, /不存在模型/);
    return true;
  });
  assert.equal(calls, 2, '失败后应恰好重试 1 次');
  assert.equal(retries.length, 1);
  assert.match(retries[0]!, /无法连接 Ollama/);
});

test('OllamaEmbedder：HTTP 404 判定为模型不存在，提示 ollama pull', async () => {
  let calls = 0;
  const retries: string[] = [];
  const fetchImpl = (async () => {
    calls++;
    return jsonResponse({ error: 'model "missing-model" not found, try pulling it first' }, 404);
  }) as typeof fetch;

  const embedder = new OllamaEmbedder(baseConfig({ model: 'missing-model' }), {
    fetchImpl,
    onRetry: (message) => retries.push(message),
  });

  await assert.rejects(embedder.embed(['测试文本']), (error: unknown) => {
    assert.ok(error instanceof EmbeddingError);
    assert.equal(error.kind, 'model_missing');
    assert.match(error.message, /Ollama 中不存在模型「missing-model」/);
    assert.match(error.message, /HTTP 404/);
    assert.match(error.message, /try pulling it first/);
    assert.match(error.message, /ollama pull missing-model/);
    assert.match(error.message, /\.vec\/config\.json/);
    assert.doesNotMatch(error.message, /无法连接 Ollama/);
    return true;
  });
  assert.equal(calls, 2, '404 也按约定重试 1 次后报错');
  assert.equal(retries.length, 1);
});

test('OllamaEmbedder：超时、非 404 的 HTTP 错误与响应格式异常', async () => {
  // 1) 超时：fetch 抛出 TimeoutError 或 AbortError
  const timeoutFetch = (async () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  }) as typeof fetch;
  const timeoutEmbedder = new OllamaEmbedder(baseConfig({ timeoutMs: 120000 }), {
    fetchImpl: timeoutFetch,
  });
  await assert.rejects(timeoutEmbedder.embed(['x']), (error: unknown) => {
    assert.ok(error instanceof EmbeddingError);
    assert.equal(error.kind, 'timeout');
    assert.match(error.message, /超时/);
    assert.match(error.message, /120000/);
    assert.match(error.message, /timeoutMs/);
    return true;
  });

  // 2) 其他 HTTP 错误保持为 http 类型
  const httpFetch = (async () => jsonResponse({ error: 'internal boom' }, 503)) as typeof fetch;
  const httpEmbedder = new OllamaEmbedder(baseConfig(), { fetchImpl: httpFetch });
  await assert.rejects(httpEmbedder.embed(['x']), (error: unknown) => {
    assert.ok(error instanceof EmbeddingError);
    assert.equal(error.kind, 'http');
    assert.match(error.message, /HTTP 503/);
    assert.match(error.message, /internal boom/);
    return true;
  });

  // 3) 返回向量维度与配置不一致
  let dimCalls = 0;
  const wrongDimFetch = (async () => {
    dimCalls++;
    return jsonResponse({ embeddings: [[1, 2, 3]] });
  }) as typeof fetch;
  const wrongDimEmbedder = new OllamaEmbedder(baseConfig({ dimension: 2 }), { fetchImpl: wrongDimFetch });
  await assert.rejects(wrongDimEmbedder.embed(['x']), (error: unknown) => {
    assert.ok(error instanceof EmbeddingError);
    assert.equal(error.kind, 'dimension_mismatch');
    assert.match(error.message, /期望 2 维，实际 3 维/);
    assert.match(error.message, /删除 \.vec/);
    return true;
  });
  assert.equal(dimCalls, 2, '维度异常同样重试一次');

  // 4) 响应不是 JSON 或缺少 embeddings
  const badJsonFetch = (async () => new Response('<html>not json</html>', { status: 200 })) as typeof fetch;
  const badJsonEmbedder = new OllamaEmbedder(baseConfig(), { fetchImpl: badJsonFetch });
  await assert.rejects(badJsonEmbedder.embed(['x']), (error: unknown) => {
    assert.ok(error instanceof EmbeddingError);
    assert.equal(error.kind, 'invalid_response');
    assert.match(error.message, /不是合法 JSON/);
    return true;
  });

  const wrongShapeFetch = (async () => jsonResponse({ result: 'oops' })) as typeof fetch;
  const wrongShapeEmbedder = new OllamaEmbedder(baseConfig(), { fetchImpl: wrongShapeFetch });
  await assert.rejects(wrongShapeEmbedder.embed(['x']), (error: unknown) => {
    assert.ok(error instanceof EmbeddingError);
    assert.equal(error.kind, 'invalid_response');
    assert.match(error.message, /响应格式异常/);
    return true;
  });
});
