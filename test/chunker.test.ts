/**
 * 分块器单元测试：Markdown 标题路径与小节范围、超长小节按段落/句子/硬切、
 * 重叠与行号、代码按行分块与滑窗重叠、确定性。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  chunkFile,
  chunkMarkdown,
  chunkPlainText,
  normalizeNewlines,
  type ChunkOptions,
} from '../src/chunker.ts';

const DEFAULT_TEST_OPTIONS: ChunkOptions = { maxChunkChars: 800, chunkOverlap: 80 };

function bodyOf(content: string, heading: string): string {
  return heading ? content.slice(heading.length + 1) : content;
}

/** 模拟分块器的重叠规则：从上一块末尾取约 overlap 字符，跳过开头空白。 */
function expectedOverlap(prevBody: string, overlapChars: number): string {
  let start = Math.max(0, prevBody.length - overlapChars);
  while (start < prevBody.length && /\s/.test(prevBody[start]!)) start++;
  return prevBody.slice(start);
}

test('Markdown：按标题切分，维护标题路径、小节范围与准确行号', () => {
  const md =
    '前言段落。\n' + // 1
    '\n' + // 2
    '# 一级标题\n' + // 3
    '一级正文。\n' + // 4
    '\n' + // 5
    '## 二级标题\n' + // 6
    '二级正文第一行\n' + // 7
    '二级正文第二行\n' + // 8
    '\n' + // 9
    '### 三级标题\n' + // 10
    '三级正文。\n' + // 11
    '\n' + // 12
    '## 另一个二级\n' + // 13
    '另一个正文。\n' + // 14
    '\n' + // 15
    '# 第二个一级\n' + // 16
    '结尾。\n'; // 17

  const chunks = chunkMarkdown(md, DEFAULT_TEST_OPTIONS);
  assert.equal(chunks.length, 6);

  // 1) 第一个标题之前的前导内容：无标题前缀，小节结束于标题前一行
  assert.deepEqual(chunks[0], {
    startLine: 1,
    endLine: 1,
    sectionStart: 1,
    sectionEnd: 2,
    heading: '',
    content: '前言段落。',
  });

  // 2) H1 的直接正文，下一同级 H1 在第 16 行；小节范围包含其下所有子标题，直到第 15 行
  assert.deepEqual(chunks[1], {
    startLine: 4,
    endLine: 4,
    sectionStart: 3,
    sectionEnd: 15,
    heading: '一级标题',
    content: '一级标题\n一级正文。',
  });

  // 3) H2：标题路径含父级；小节结束于下一个同级 H2（第 13 行）前一行
  assert.deepEqual(chunks[2], {
    startLine: 7,
    endLine: 8,
    sectionStart: 6,
    sectionEnd: 12,
    heading: '一级标题 > 二级标题',
    content: '一级标题 > 二级标题\n二级正文第一行\n二级正文第二行',
  });

  // 4) H3：嵌套标题路径；结束于下一个更高级 H2（第 13 行）前一行
  assert.deepEqual(chunks[3], {
    startLine: 11,
    endLine: 11,
    sectionStart: 10,
    sectionEnd: 12,
    heading: '一级标题 > 二级标题 > 三级标题',
    content: '一级标题 > 二级标题 > 三级标题\n三级正文。',
  });

  // 5) 同级 H2 弹出三级标题，但仍保留 H1 路径
  assert.deepEqual(chunks[4], {
    startLine: 14,
    endLine: 14,
    sectionStart: 13,
    sectionEnd: 15,
    heading: '一级标题 > 另一个二级',
    content: '一级标题 > 另一个二级\n另一个正文。',
  });

  // 6) 新的 H1 弹出旧标题栈，路径不再包含上一节
  assert.deepEqual(chunks[5], {
    startLine: 17,
    endLine: 17,
    sectionStart: 16,
    sectionEnd: 17,
    heading: '第二个一级',
    content: '第二个一级\n结尾。',
  });
});

test('Markdown：只识别 ^#{1,6}\\s 标题，frontmatter 作为前导正文', () => {
  const md = ['---', 'title: 示例', '---', '#不是标题', '####### 七个井号', '# 真标题', '真正文', ''].join('\n');
  const chunks = chunkMarkdown(md, DEFAULT_TEST_OPTIONS);
  assert.equal(chunks.length, 2);

  assert.equal(chunks[0]!.heading, '');
  assert.equal(chunks[0]!.sectionStart, 1);
  assert.equal(chunks[0]!.sectionEnd, 5);
  assert.equal(chunks[0]!.startLine, 1);
  assert.equal(chunks[0]!.endLine, 5);
  assert.equal(chunks[0]!.content, ['---', 'title: 示例', '---', '#不是标题', '####### 七个井号'].join('\n'));

  assert.equal(chunks[1]!.heading, '真标题');
  assert.equal(chunks[1]!.content, '真标题\n真正文');
  assert.equal(chunks[1]!.startLine, 7);
  assert.equal(chunks[1]!.endLine, 7);
  assert.equal(chunks[1]!.sectionStart, 6);
  assert.equal(chunks[1]!.sectionEnd, 7);
});

test('Markdown：超长小节按空行分段，整段成块、重叠约 chunkOverlap、行号准确', () => {
  const options: ChunkOptions = { maxChunkChars: 200, chunkOverlap: 50 };
  const paragraphs = Array.from({ length: 8 }, (_, i) => `段落${i}：${'甲'.repeat(144)}。`);
  // 行 1 标题，行 2 空行，之后每段占奇数行 3,5,...,17
  const md = ['# 长章节', '', ...paragraphs.flatMap((p, i) => (i === 0 ? [p] : ['', p])), ''].join('\n');
  const chunks = chunkMarkdown(md, options);

  assert.equal(chunks.length, paragraphs.length);
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    const body = bodyOf(chunk.content, chunk.heading);
    const line = 3 + i * 2;

    // 每个段落独立成块（再加前置重叠）；内容不跨段切开。
    // 块内容包含来自上一段末尾的重叠，因此 i>0 的 startLine 是上一段所在行，endLine 是本段行。
    assert.equal(chunk.heading, '长章节');
    assert.equal(chunk.startLine, i === 0 ? line : line - 2);
    assert.equal(chunk.endLine, line);
    assert.equal(chunk.sectionStart, 1);
    assert.equal(chunk.sectionEnd, 17);

    if (i === 0) {
      assert.equal(body, paragraphs[0]);
      assert.equal(chunk.content, `长章节\n${paragraphs[0]}`);
    } else {
      // 新块开头的 50 字符恰好是上一块末尾 50 字符
      assert.equal(body.slice(0, 50), chunks[i - 1]!.content.slice(-50));
      // 去掉重叠后是空行分隔 + 本段完整正文
      assert.equal(body.slice(50), `\n\n${paragraphs[i]}`);
      // 块正文长度约等于上限（重叠 + 分隔 + 整段，最多超出上限一个段落级重叠）
      assert.ok(body.length <= options.maxChunkChars + options.chunkOverlap + 2);
    }
    // 完整保留整段，不切断句子
    assert.ok(body.endsWith(`${'甲'.repeat(144)}。`));
  }

  // 同样内容任何时候切分结果完全一致
  assert.deepEqual(chunkMarkdown(md, options), chunks);
});

test('Markdown：超长段落按句子切分，不破句、句间无空格时重叠精确', () => {
  const options: ChunkOptions = { maxChunkChars: 50, chunkOverlap: 12 };
  const sentences = [
    '第一句话介绍背景。',
    '第二句话说明目标并且补充一些细节。',
    '第三句话讨论具体实现方式。',
    '第四句话强调性能要求。',
    '第五句话描述测试策略。',
    '第六句话总结全部内容。',
    '第七句话给出后续计划。',
    '第八句话作为结尾。',
  ];
  const paragraph = sentences.join('');
  const md = `# 句子测试\n\n${paragraph}\n`;
  const chunks = chunkMarkdown(md, options);

  assert.ok(chunks.length >= 3, '段落应被拆成多块');
  const bodies: string[] = [];
  for (const chunk of chunks) {
    const body = bodyOf(chunk.content, chunk.heading);
    bodies.push(body);
    assert.equal(chunk.heading, '句子测试');
    assert.equal(chunk.startLine, 3);
    assert.equal(chunk.endLine, 3);
    assert.equal(chunk.sectionStart, 1);
    assert.equal(chunk.sectionEnd, 3);
    // 每块都以完整句子结束，不会停在句子中间
    assert.match(body, /[。！？；.!?;]$/);
    assert.ok(body.length <= options.maxChunkChars);
  }

  // 每句原文至少完整出现在某一块中（没有任何一句被拆开）
  for (const sentence of sentences) {
    assert.ok(bodies.some((body) => body.includes(sentence)), `句子应完整出现：${sentence}`);
  }
  // 相邻块保留 12 字符重叠，且重叠内容来自上一块末尾
  for (let i = 1; i < bodies.length; i++) {
    assert.equal(bodies[i]!.slice(0, 12), bodies[i - 1]!.slice(-12));
  }
});

test('Markdown：多行超长段落按句子切分，保持行号并正确识别英文句点/小数', () => {
  const options: ChunkOptions = { maxChunkChars: 45, chunkOverlap: 10 };
  const lines = [
    '# 混合', // 1
    '', // 2
    '第一句说明背景信息。', // 3
    '第二句包含圆周率3.14这个数字。', // 4
    '第三句继续补充内容。', // 5
    '第四句总结全文。', // 6
  ];
  const md = `${lines.join('\n')}\n`;
  const chunks = chunkMarkdown(md, options);

  assert.ok(chunks.length >= 2);
  const bodies: string[] = [];
  let previousStart = 0;
  for (const chunk of chunks) {
    const body = bodyOf(chunk.content, chunk.heading);
    bodies.push(body);
    assert.equal(chunk.heading, '混合');
    assert.equal(chunk.sectionStart, 1);
    assert.equal(chunk.sectionEnd, 6);
    assert.ok(chunk.startLine >= 3 && chunk.startLine <= 6);
    assert.ok(chunk.endLine >= chunk.startLine && chunk.endLine <= 6);
    assert.ok(chunk.startLine >= previousStart, '块的行号应按顺序推进');
    previousStart = chunk.startLine;
    // 重叠中的换行不会破坏块尾的完整句子
    assert.match(body, /[。！？；.!?;]$/);
    assert.ok(body.length <= options.maxChunkChars);
  }
  assert.equal(chunks[0]!.startLine, 3);
  assert.equal(chunks[chunks.length - 1]!.endLine, 6);

  // 句子跨行/小数场景不被拆坏
  for (const sentence of [
    '第一句说明背景信息。',
    '第二句包含圆周率3.14这个数字。',
    '第三句继续补充内容。',
    '第四句总结全文。',
  ]) {
    assert.ok(bodies.some((body) => body.includes(sentence)), `句子应完整出现：${sentence}`);
  }
  // 相邻块有重叠（开头空白被跳过时重叠略短，但仍是上一块的后缀）
  for (let i = 1; i < bodies.length; i++) {
    const overlap = expectedOverlap(bodies[i - 1]!, options.chunkOverlap);
    assert.ok(overlap.length > 0);
    assert.ok(bodies[i]!.startsWith(overlap), `块 ${i + 1} 应以重叠内容开头`);
  }
});

test('Markdown：单句自身超过上限时才硬切，且拼接可还原原文', () => {
  const options: ChunkOptions = { maxChunkChars: 30, chunkOverlap: 5 };
  const sentence = `${'甲'.repeat(70)}。`;
  const md = `# 硬切\n\n${sentence}\n`;
  const chunks = chunkMarkdown(md, options);

  assert.equal(chunks.length, 3);
  const bodies = chunks.map((chunk) => bodyOf(chunk.content, chunk.heading));
  assert.equal(bodies.length, 3);

  // 第一个原子 [0,30)，第二块 = 上一块末尾 5 字符 + 新原子 [30,60)，第三块同理
  assert.equal(bodies[0], sentence.slice(0, 30));
  assert.equal(bodies[1], sentence.slice(25, 60));
  assert.equal(bodies[2], sentence.slice(55, 71));
  // 去掉重叠前缀后，三段无缝还原原句
  const reconstructed = bodies[0]! + bodies[1]!.slice(5) + bodies[2]!.slice(5);
  assert.equal(reconstructed, sentence);

  chunks.forEach((chunk, i) => {
    assert.equal(chunk.heading, '硬切');
    assert.equal(chunk.startLine, 3);
    assert.equal(chunk.endLine, 3);
    assert.equal(chunk.sectionStart, 1);
    assert.equal(chunk.sectionEnd, 3);
    if (i > 0) {
      assert.equal(bodies[i]!.slice(0, 5), bodies[i - 1]!.slice(-5));
    }
  });
});

test('Markdown：重叠不会跨小节', () => {
  const options: ChunkOptions = { maxChunkChars: 30, chunkOverlap: 15 };
  const md = [
    '# 第一节',
    '第一节的第一句比较长一些。第一节的第二句也比较长一些。第一节的第三句仍然比较长。',
    '# 第二节',
    '第二节只讨论自己的主题，不应携带上一小节的任何内容。',
    '',
  ].join('\n');
  const chunks = chunkMarkdown(md, options);
  const firstSection = chunks.filter((chunk) => chunk.heading === '第一节');
  const secondSection = chunks.filter((chunk) => chunk.heading === '第二节');

  assert.ok(firstSection.length >= 2);
  assert.equal(secondSection.length, 1);
  assert.ok(secondSection[0]!.content.startsWith('第二节\n第二节只讨论自己的主题'));
  // 第二节块正文中不包含第一节的正文
  assert.ok(!bodyOf(secondSection[0]!.content, secondSection[0]!.heading).includes('第一节的'));
});

test('代码：按空行分组累积、整行不切断、超长块按整行滑窗重叠', () => {
  const options: ChunkOptions = { maxChunkChars: 120, chunkOverlap: 30 };
  const sourceLines: string[] = [];
  sourceLines.push('// 顶部说明'); // 1
  sourceLines.push('const first = 1;'); // 2
  sourceLines.push(''); // 3
  // 行 4..33：一个 30 行的连续代码块，每行约 39 字符，远超上限
  for (let i = 0; i < 30; i++) {
    sourceLines.push(`const value${String(i).padStart(2, '0')} = "line-${i}-payload";`);
  }
  sourceLines.push(''); // 34
  sourceLines.push('const tailA = 1;'); // 35
  sourceLines.push('const tailB = 2;'); // 36
  sourceLines.push('const tailC = 3;'); // 37
  const source = `${sourceLines.join('\n')}\n`;
  const chunks = chunkPlainText(source, options);

  assert.ok(chunks.length >= 5, '长代码块应被切成多个窗口');
  assert.equal(chunks[0]!.content, '// 顶部说明\nconst first = 1;');
  assert.equal(chunks[0]!.startLine, 1);
  assert.equal(chunks[0]!.endLine, 2);
  assert.equal(chunks[chunks.length - 1]!.endLine, 37);
  assert.ok(chunks[chunks.length - 1]!.content.endsWith('const tailA = 1;\nconst tailB = 2;\nconst tailC = 3;'));

  for (const chunk of chunks) {
    assert.equal(chunk.heading, '');
    assert.equal(chunk.sectionStart, 1);
    assert.equal(chunk.sectionEnd, 37);
    assert.ok(chunk.startLine >= 1 && chunk.endLine <= 37 && chunk.startLine <= chunk.endLine);

    const lines = chunk.content.split('\n');
    // 正常窗口（不含整行超限的单行）正文不超过上限
    assert.ok(lines.length > 1 || lines[0]!.length <= options.maxChunkChars);
    if (lines.length > 1) {
      assert.ok(chunk.content.length <= options.maxChunkChars);
    }

    // 行号与内容逐行对应：不切断任何一行，跨空行时行号仍连续
    assert.equal(lines.length, chunk.endLine - chunk.startLine + 1);
    for (let offset = 0; offset < lines.length; offset++) {
      const sourceLine = sourceLines[chunk.startLine - 1 + offset] ?? '';
      assert.equal(lines[offset], sourceLine, `第 ${chunk.startLine + offset} 行内容应一致`);
    }
  }

  // 相邻块以整行重叠：上一块最后一行会出现在下一块开头
  for (let i = 1; i < chunks.length; i++) {
    const prevLines = chunks[i - 1]!.content.split('\n');
    const prevLastLine = prevLines[prevLines.length - 1]!;
    const nextLines = chunks[i]!.content.split('\n');
    assert.ok(nextLines.includes(prevLastLine), `块 ${i + 1} 应重叠上一块的最后一行`);
    // 每块都必须向前推进新的源码行（endLine 严格递增）；startLine 因包含重叠行可不严格递增
    assert.ok(chunks[i]!.endLine > chunks[i - 1]!.endLine);
    assert.ok(chunks[i]!.startLine >= chunks[i - 1]!.startLine);
  }

  // 同样的输入得到完全相同的块
  assert.deepEqual(chunkPlainText(source, options), chunks);
});

test('代码：单行本身超过上限时仍不切断行', () => {
  const options: ChunkOptions = { maxChunkChars: 120, chunkOverlap: 30 };
  const hugeLine = `const huge = "${'x'.repeat(300)}";`;
  const source = `const a = 1;\n${hugeLine}\nconst b = 2;\n`;
  const chunks = chunkPlainText(source, options);

  assert.equal(chunks.length, 3);
  const hugeChunk = chunks.find((chunk) => chunk.content === hugeLine);
  assert.ok(hugeChunk, '超长单行应完整保留在某一块中');
  assert.equal(hugeChunk.startLine, 2);
  assert.equal(hugeChunk.endLine, 2);
  assert.ok(hugeChunk.content.length > options.maxChunkChars);
  assert.equal(chunks[0]!.startLine, 1);
  assert.equal(chunks[2]!.startLine, 3);
});

test('空白文件与扩展名路由', () => {
  const options: ChunkOptions = { maxChunkChars: 100, chunkOverlap: 10 };
  assert.deepEqual(chunkFile('empty.md', '', options), []);
  assert.deepEqual(chunkFile('blank.ts', '  \n\n\t\n', options), []);
  assert.deepEqual(chunkMarkdown('', options), []);
  assert.deepEqual(chunkPlainText('', options), []);

  // .md/.mdx 走 Markdown 规则，.py 等代码走纯文本规则（即使以 # 开头也不算标题）
  const mdChunks = chunkFile('guide.md', '# 标题\n正文', options);
  assert.equal(mdChunks.length, 1);
  assert.equal(mdChunks[0]!.heading, '标题');

  const mdxChunks = chunkFile('guide.mdx', '# 标题\n正文', options);
  assert.equal(mdxChunks[0]!.heading, '标题');

  const pyChunks = chunkFile('app.py', '# 这是注释\nprint(1)', options);
  assert.equal(pyChunks.length, 1);
  assert.equal(pyChunks[0]!.heading, '');
  assert.equal(pyChunks[0]!.content, '# 这是注释\nprint(1)');

  // CRLF 统一为 LF，行号不偏移
  assert.equal(normalizeNewlines('a\r\nb\rc'), 'a\nb\nc');
  const crlfChunks = chunkMarkdown('# 标题\r\n\r\n正文第一行\r\n正文第二行\r\n', options);
  assert.equal(crlfChunks.length, 1);
  assert.equal(crlfChunks[0]!.content, '标题\n正文第一行\n正文第二行');
  assert.equal(crlfChunks[0]!.startLine, 3);
  assert.equal(crlfChunks[0]!.endLine, 4);
  assert.equal(crlfChunks[0]!.sectionStart, 1);
  assert.equal(crlfChunks[0]!.sectionEnd, 4);
});

test('回归：多空行压缩 + 链式重叠时 startLine 指向真实源码行，不落到空行', () => {
  const options: ChunkOptions = { maxChunkChars: 800, chunkOverlap: 80 };
  const A = '甲'.repeat(710);
  const B = '乙'.repeat(12);
  const C = '丙'.repeat(75);
  const D = '丁'.repeat(750);
  // 行 1 标题，行 2 空行，行 3 为甲段，行 4-6 三个空行，行 7 乙段，行 8-10 空行，
  // 行 11 丙段，行 12-14 空行，行 15 丁段
  const md = ['# T', '', A, '', '', '', B, '', '', '', C, '', '', '', D, ''].join('\n');
  const chunks = chunkMarkdown(md, options);

  assert.equal(chunks.length, 3);
  assert.deepEqual(
    chunks.map((chunk) => [chunk.startLine, chunk.endLine]),
    [
      [3, 7],
      [3, 11],
      [7, 15],
    ],
  );

  const bodies = chunks.map((chunk) => bodyOf(chunk.content, chunk.heading));
  // 相邻块保持 80 字符重叠
  assert.equal(bodies[0]!.slice(-80), bodies[1]!.slice(0, 80));
  assert.equal(bodies[1]!.slice(-80), bodies[2]!.slice(0, 80));
  // 第 3 块的重叠起点落在第 2 块自身的重叠前缀里（乙段最后 3 字符），其真实源码行是第 7 行；
  // 旧实现按压缩后的 "\n\n" 反推会错误得到第 5 行（空行）
  assert.ok(bodies[2]!.startsWith('乙乙乙\n\n丙丙丙'));
  const sourceLines = md.split('\n');
  assert.equal(chunks[2]!.startLine, 7);
  assert.ok(sourceLines[chunks[2]!.startLine - 1]!.startsWith('乙'));
  assert.equal(sourceLines[4]!.trim(), '', '第 5 行是空行，不应作为块起点');
  for (const chunk of chunks) {
    assert.equal(chunk.heading, 'T');
    assert.equal(chunk.sectionStart, 1);
    assert.equal(chunk.sectionEnd, 15);
    assert.notEqual(sourceLines[chunk.startLine - 1]!.trim(), '');
  }
});

test('回归：连续多次链式重叠的 startLine/endLine 始终与块首尾真实字符所在行一致', () => {
  const options: ChunkOptions = { maxChunkChars: 60, chunkOverlap: 25 };
  const letters = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
  const lengths = [45, 15, 30, 12, 40, 18, 25, 9];
  const lines: string[] = ['# 链式重叠', ''];
  const charToLine = new Map<string, number>();

  // 每段独占一行、使用互不相同的字母，段间放 3 个空行；空行在块正文中会被压缩成 \n\n
  letters.forEach((letter, i) => {
    if (i > 0) lines.push('', '', '');
    lines.push(letter.repeat(lengths[i]!));
    charToLine.set(letter, lines.length); // 刚 push 后 lines.length 即该段的 1-based 行号
  });
  const md = `${lines.join('\n')}\n`;
  const totalLines = lines.length;
  const chunks = chunkMarkdown(md, options);

  assert.equal(totalLines, 31);
  assert.ok(chunks.length >= 6, '应产生足够多的块以覆盖多次连续重叠');
  const bodies: string[] = [];
  for (const chunk of chunks) {
    const body = bodyOf(chunk.content, chunk.heading);
    bodies.push(body);
    // 每段只有一个唯一字母；所有非空白字符都来自这些字母，可直接由首尾字符反查真实源码行
    const nonWhitespace = Array.from(body).filter((ch) => /\S/.test(ch));
    assert.ok(nonWhitespace.length > 0);
    const firstChar = nonWhitespace[0]!;
    const lastChar = nonWhitespace[nonWhitespace.length - 1]!;
    assert.equal(chunk.startLine, charToLine.get(firstChar), `块起点应为 ${firstChar} 所在行`);
    assert.equal(chunk.endLine, charToLine.get(lastChar), `块终点应为 ${lastChar} 所在行`);
    assert.ok(chunk.startLine <= chunk.endLine);
    assert.equal(chunk.heading, '链式重叠');
    assert.equal(chunk.sectionStart, 1);
    assert.equal(chunk.sectionEnd, 31);
  }

  // 相邻块仍然保留约 25 字符重叠（开头空白被跳过时取实际后缀），且重叠不会跨小节
  for (let i = 1; i < bodies.length; i++) {
    const overlap = expectedOverlap(bodies[i - 1]!, options.chunkOverlap);
    assert.ok(overlap.length > 0);
    assert.ok(bodies[i]!.startsWith(overlap), `块 ${i + 1} 应以块 ${i} 的后缀重叠开头`);
  }
});
