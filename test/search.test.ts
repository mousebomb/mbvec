/**
 * 检索测试：使用受控假嵌入器验证余弦 KNN 排序、返回字段、中文查询命中及各类错误提示。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Embedder } from '../src/embedder.ts';
import { indexProject } from '../src/indexer.ts';
import { makeSnippet, searchProject } from '../src/search.ts';
import type { MbvecConfig, Workspace } from '../src/types.ts';
import { FakeEmbedder, removeDir, setupWorkspace, testConfig, writeProjectFile } from './helpers.ts';

const FRUIT_DOC = [
  '# 水果', // 1
  '', // 2
  '## 苹果', // 3
  '苹果是一种常见的水果，口感清脆香甜。', // 4
  '', // 5
  '## 香蕉', // 6
  '香蕉是黄色的热带水果，富含钾元素。', // 7
  '', // 8
  '# 其他', // 9
  '这里记录了一些无关内容。', // 10
  '',
].join('\n');

const TECH_DOC = [
  '# 运维', // 1
  '', // 2
  '## 数据库备份', // 3
  '每天凌晨自动备份数据库，备份文件保留三十天。', // 4
  '', // 5
  '## 发布流程', // 6
  '先运行测试，再滚动发布到生产环境。', // 7
  '',
].join('\n');

/**
 * 受控语义向量（维度 4）：
 * [0] 苹果、[1] 香蕉、[2] 数据库/备份、[3] 发布/生产环境，其他维度用 0.05 打底。
 */
function controlledVector(text: string): number[] {
  const vector = [0.05, 0.05, 0.05, 0.05];
  if (text.includes('苹果') || /apple/i.test(text)) {
    vector[0] = 1;
  } else if (text.includes('香蕉')) {
    vector[1] = 1;
  } else if (text.includes('数据库') || text.includes('备份')) {
    vector[2] = 1;
  } else if (text.includes('发布') || text.includes('生产环境')) {
    vector[3] = 1;
  }
  return vector;
}

/** 记录请求次数的受控嵌入器。 */
class ControlledEmbedder implements Embedder {
  calls = 0;

  async embed(texts: string[]): Promise<number[][]> {
    this.calls += texts.length;
    return texts.map(controlledVector);
  }
}

async function setupIndexedProject(): Promise<{
  config: MbvecConfig;
  workspace: Workspace;
  embedder: ControlledEmbedder;
}> {
  const config = testConfig({ dimension: 4, maxChunkChars: 200, chunkOverlap: 20 });
  const workspace = setupWorkspace(config);
  writeProjectFile(workspace.root, 'fruit.md', FRUIT_DOC);
  writeProjectFile(workspace.root, 'tech.md', TECH_DOC);
  const embedder = new ControlledEmbedder();
  const summary = await indexProject({ workspace, config, embedder, cwd: workspace.root });
  assert.equal(summary.totalChunks, 5);
  assert.equal(summary.failedFiles, 0);
  embedder.calls = 0;
  return { config, workspace, embedder };
}

test('search：余弦 KNN 排序、中文查询命中、字段与片段完整', async () => {
  const { config, workspace, embedder } = await setupIndexedProject();
  try {
    const results = await searchProject({
      workspace,
      config,
      embedder,
      query: '苹果',
      top: 3,
    });
    assert.equal(results.length, 3);
    assert.equal(embedder.calls, 1);

    const top = results[0]!;
    assert.equal(top.path, 'fruit.md');
    assert.equal(top.heading, '水果 > 苹果');
    assert.equal(top.startLine, 4);
    assert.equal(top.endLine, 4);
    assert.equal(top.sectionStart, 3);
    assert.equal(top.sectionEnd, 5);
    assert.ok(top.score > 0.99, `苹果块应与查询高度相似，实际分数 ${top.score}`);
    assert.ok(top.snippet.includes('苹果是一种常见的水果'));
    assert.ok(Array.from(top.snippet).length <= 201);

    // JSON 字段集合与约定一致
    assert.deepEqual(Object.keys(top).sort(), [
      'endLine',
      'heading',
      'path',
      'score',
      'sectionEnd',
      'sectionStart',
      'snippet',
      'startLine',
    ]);
    const roundTripped = JSON.parse(JSON.stringify(results)) as Array<Record<string, unknown>>;
    assert.equal(roundTripped[0]!.path, 'fruit.md');
    assert.equal(roundTripped[0]!.heading, '水果 > 苹果');
    assert.equal(roundTripped[0]!.startLine, 4);

    // 余弦相似度应随相关性单调下降（苹果 > 无关内容）
    for (let i = 1; i < results.length; i++) {
      assert.ok(results[i - 1]!.score >= results[i]!.score);
    }

    // 另一个中文查询命中运维文档的数据库备份小节
    const backup = await searchProject({
      workspace,
      config,
      embedder,
      query: '数据库怎么备份',
      top: 2,
    });
    assert.equal(backup.length, 2);
    assert.equal(backup[0]!.path, 'tech.md');
    assert.equal(backup[0]!.heading, '运维 > 数据库备份');
    assert.equal(backup[0]!.startLine, 4);
    assert.equal(backup[0]!.endLine, 4);
    assert.equal(backup[0]!.sectionStart, 3);
    assert.equal(backup[0]!.sectionEnd, 5);
    assert.ok(backup[0]!.score > 0.99);
    assert.ok(backup[0]!.snippet.includes('备份文件保留三十天'));

    // --top 限制返回条数
    const limited = await searchProject({ workspace, config, embedder, query: '苹果', top: 1 });
    assert.equal(limited.length, 1);
    assert.equal(limited[0]!.path, 'fruit.md');

    // 返回条数大于块数时返回全部 5 块
    const all = await searchProject({ workspace, config, embedder, query: '发布流程', top: 50 });
    assert.equal(all.length, 5);
    assert.equal(all[0]!.path, 'tech.md');
    assert.equal(all[0]!.heading, '运维 > 发布流程');
    assert.equal(all[0]!.startLine, 7);
    assert.equal(all[0]!.sectionStart, 6);
    assert.equal(all[0]!.sectionEnd, 7);
  } finally {
    removeDir(workspace.root);
  }
});

test('search：未建索引、空索引、模型/维度不一致、向量维度异常均给出中文错误', async () => {
  const config = testConfig({ dimension: 4 });

  // 1) init 后尚未 index：数据库文件不存在
  const emptyWorkspace = setupWorkspace(config);
  try {
    const embedder = new ControlledEmbedder();
    await assert.rejects(
      searchProject({ workspace: emptyWorkspace, config, embedder, query: '苹果' }),
      /尚未建立索引.*mbvec index/,
    );
    assert.equal(embedder.calls, 0, '未建索引时不应调用嵌入器');

    // 2) 已建立但没有任何块的空索引
    const indexEmbedder = new ControlledEmbedder();
    const emptySummary = await indexProject({
      workspace: emptyWorkspace,
      config,
      embedder: indexEmbedder,
      cwd: emptyWorkspace.root,
    });
    assert.equal(emptySummary.totalChunks, 0);
    const searchEmbedder = new ControlledEmbedder();
    await assert.rejects(
      searchProject({ workspace: emptyWorkspace, config, embedder: searchEmbedder, query: '任意查询' }),
      /索引为空/,
    );
    assert.equal(searchEmbedder.calls, 0, '空索引不应调用嵌入器');
  } finally {
    removeDir(emptyWorkspace.root);
  }

  // 3) 已建立的索引：模型/维度与配置不一致时，在嵌入前报错
  const { workspace } = await setupIndexedProject();
  try {
    const embedder = new ControlledEmbedder();

    const wrongModel: MbvecConfig = { ...config, model: 'another-embedding-model' };
    await assert.rejects(
      searchProject({ workspace, config: wrongModel, embedder, query: '苹果' }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /索引记录的模型/);
        assert.match(error.message, /\.vec/);
        assert.match(error.message, /重新/);
        return true;
      },
    );

    const wrongDimension: MbvecConfig = { ...config, dimension: 8 };
    await assert.rejects(
      searchProject({ workspace, config: wrongDimension, embedder, query: '苹果' }),
      /向量维度.*\.vec/s,
    );
    assert.equal(embedder.calls, 0, '模型或维度冲突时不应调用嵌入器');

    // 4) 嵌入器返回的查询向量维度与索引不一致
    const badEmbedder = new FakeEmbedder(3);
    await assert.rejects(
      searchProject({ workspace, config, embedder: badEmbedder, query: '苹果' }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /嵌入向量维度不一致/);
        assert.match(error.message, /\.vec/);
        return true;
      },
    );

    // 5) 空查询与非法 top
    await assert.rejects(searchProject({ workspace, config, embedder, query: '   ' }), /不能为空/);
    await assert.rejects(searchProject({ workspace, config, embedder, query: '苹果', top: 0 }), /--top/);
  } finally {
    removeDir(workspace.root);
  }
});

test('回归：多空行 + 链式重叠的块在检索结果中返回准确 startLine/endLine', async () => {
  const config = testConfig({ dimension: 4, maxChunkChars: 800, chunkOverlap: 80 });
  const workspace = setupWorkspace(config);
  try {
    const A = '甲'.repeat(710);
    const B = '乙'.repeat(12);
    const C = '丙'.repeat(75);
    const D = '丁'.repeat(750);
    const md = ['# T', '', A, '', '', '', B, '', '', '', C, '', '', '', D, ''].join('\n');
    writeProjectFile(workspace.root, 'chain.md', md);
    const indexEmbedder = new ControlledEmbedder();
    const summary = await indexProject({ workspace, config, embedder: indexEmbedder, cwd: workspace.root });
    assert.equal(summary.totalChunks, 3);

    const results = await searchProject({
      workspace,
      config,
      embedder: new ControlledEmbedder(),
      query: '任意查询',
      top: 3,
    });
    assert.equal(results.length, 3);
    // 三块向量相同，按距离、路径、chunk_index 稳定排序；检索返回的行号必须与块真实源码位置一致
    assert.deepEqual(
      results.map((result) => [result.startLine, result.endLine]),
      [
        [3, 7],
        [3, 11],
        [7, 15],
      ],
    );
    const third = results[2]!;
    assert.equal(third.path, 'chain.md');
    assert.equal(third.heading, 'T');
    assert.equal(third.sectionStart, 1);
    assert.equal(third.sectionEnd, 15);
    assert.ok(third.snippet.startsWith('T 乙乙乙'), '第 3 块应以第 7 行乙段尾部重叠开头');
    assert.ok(results.every((result) => result.startLine !== 5), '不能把空行第 5 行作为块起点');
  } finally {
    removeDir(workspace.root);
  }
});

test('makeSnippet：压缩空白并按约 200 字截断', () => {
  assert.equal(makeSnippet('  第一行\n\n第二行  第三行  '), '第一行 第二行 第三行');
  const long = makeSnippet('字'.repeat(205), 200);
  assert.equal(Array.from(long).length, 201, '200 个字符加省略号');
  assert.ok(long.endsWith('…'));
  assert.equal(makeSnippet('短内容', 200), '短内容');
});
