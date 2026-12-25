/**
 * 确定性分块器：不调用 LLM，同一输入在任何时候切出的块完全一致。
 *
 * 两套规则：
 * 1. Markdown（.md/.mdx）：按 ATX 标题切分小节并维护标题路径；超长小节先按空行分段，
 *    超长段落再按句子结束符切分，单句仍超长才硬切；相邻块保留约 chunkOverlap 字符的重叠。
 * 2. 代码/纯文本：按空行分组，整行不切断；超长块按整行滑窗重叠。
 */

import path from 'node:path';
import type { RawChunk } from './types.ts';

export interface ChunkOptions {
  /** 单块正文最大字符数（不含 Markdown 标题路径前缀） */
  maxChunkChars: number;
  /** 相邻块重叠字符数 */
  chunkOverlap: number;
}

const MARKDOWN_EXTENSIONS = new Set(['.md', '.mdx']);

/** 把 CRLF / 单独 CR 统一为 LF，行号保持不变。 */
export function normalizeNewlines(content: string): string {
  return content.replace(/\r\n?/g, '\n');
}

/**
 * 根据扩展名选择分块规则。
 * @param relPath 文件相对路径，仅用于识别扩展名
 * @param content 文件原始文本
 */
export function chunkFile(relPath: string, content: string, options: ChunkOptions): RawChunk[] {
  const normalized = normalizeNewlines(content);
  if (normalized.trim() === '') return [];
  const ext = path.posix.extname(relPath).toLowerCase();
  return MARKDOWN_EXTENSIONS.has(ext)
    ? chunkMarkdown(normalized, options)
    : chunkPlainText(normalized, options);
}

/** 按逻辑行拆分：`a\nb\n` 视为 2 行；空字符串视为 0 行。 */
function getLogicalLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (text.endsWith('\n')) lines.pop();
  return lines;
}

// ---------------------------------------------------------------------------
// 通用：带字符重叠的原子打包（Markdown 使用）
// ---------------------------------------------------------------------------

interface Atom {
  text: string;
  startLine: number;
  endLine: number;
  /** 与同一流中前一个原子拼接时的分隔文本；流的第一个原子忽略该值 */
  sepBefore: string;
}

interface PackedBody {
  body: string;
  startLine: number;
  endLine: number;
  /**
   * 与 body 等长的逐字符源码行号表（按 UTF-16 码元索引）。
   * 普通原子从原文行号映射；重叠前缀直接继承上一块对应字符的行号，
   * 因此链式重叠（上一块的重叠前缀再次成为下一块的重叠）也不会因压缩空行而漂移。
   */
  charLines: number[];
}

interface OverlapSlice {
  text: string;
  /** 与 text 等长的逐字符源码行号 */
  lines: number[];
  startLine: number;
}

/**
 * 从上一块正文末尾截取约 maxChars 个字符作为下一块的前置重叠。
 * 跳过重叠开头空白；行号直接来自上一块携带的原始逐字符行号表，不从压缩后的正文反推。
 */
function trailingCharOverlap(prev: PackedBody, maxChars: number): OverlapSlice | null {
  if (maxChars <= 0 || prev.body.length === 0) return null;
  let start = Math.max(0, prev.body.length - maxChars);
  while (start < prev.body.length && /\s/.test(prev.body[start] ?? '')) start++;
  if (start >= prev.body.length) return null;

  const text = prev.body.slice(start);
  const lines = prev.charLines.slice(start);
  if (lines.length !== text.length) return null;
  return { text, lines, startLine: lines[0] ?? prev.startLine };
}

/**
 * 把一个原子的原文追加到逐字符行号表。
 * 原子内的换行符归属其结束的那一行，换行后的下一个字符行号加一；
 * 原子文本来自原始段落切片，因此这等价于源码中的真实行号。
 */
function appendAtomCharLines(charLines: number[], text: string, startLine: number): void {
  let line = startLine;
  for (let i = 0; i < text.length; i++) {
    charLines.push(line);
    if (text[i] === '\n') line++;
  }
}

/**
 * 贪心打包原子：每块正文（含重叠前缀）尽量不超过 maxChunkChars，
 * 但每块至少包含一个新原子；重叠前缀只取自上一块且限制在调用方传入的同一小节原子流内。
 */
function packAtoms(atoms: Atom[], options: ChunkOptions): PackedBody[] {
  if (atoms.length === 0) return [];
  const { maxChunkChars, chunkOverlap } = options;
  const packed: PackedBody[] = [];
  let prev: PackedBody | null = null;
  let index = 0;

  while (index < atoms.length) {
    const overlap = prev && packed.length > 0 ? trailingCharOverlap(prev, chunkOverlap) : null;
    const charLines: number[] = [];
    let body = '';
    if (overlap) {
      body = overlap.text;
      for (const line of overlap.lines) charLines.push(line);
    }
    const budget = maxChunkChars - (overlap ? overlap.text.length : 0);
    let filled = 0;
    let addedCount = 0;

    while (index < atoms.length) {
      const atom = atoms[index]!;
      // 块内首个原子：有重叠时补上原子原本的分隔符，无重叠时丢弃分隔符（避免块首空行）
      const sep = addedCount === 0 ? (overlap ? atom.sepBefore : '') : atom.sepBefore;
      const addLen = sep.length + atom.text.length;
      if (addedCount > 0 && filled + addLen > budget) break;

      // 分隔符都是空白字符，不属于任何源码字符；映射到下一个原子起始行仅用于保持表长一致。
      // 重叠起点会跳过开头空白，因此定位行号时只会落在真实原子字符或继承的重叠字符上。
      for (let i = 0; i < sep.length; i++) charLines.push(atom.startLine);
      body += sep;
      appendAtomCharLines(charLines, atom.text, atom.startLine);
      body += atom.text;
      filled += addLen;
      addedCount++;
      index++;
    }

    if (charLines.length !== body.length) {
      throw new Error('内部错误：分块的逐字符行号表长度与正文不一致');
    }
    const startLine = charLines[0] ?? 0;
    const endLine = charLines[charLines.length - 1] ?? startLine;
    const current: PackedBody = { body, startLine, endLine, charLines };
    packed.push(current);
    prev = current;
  }
  return packed;
}

// ---------------------------------------------------------------------------
// Markdown 分块
// ---------------------------------------------------------------------------

interface MarkdownHeading {
  line: number;
  level: number;
  title: string;
}

interface MarkdownSection {
  heading: string;
  bodyStart: number;
  bodyEnd: number;
  sectionStart: number;
  sectionEnd: number;
}

/** 解析 `^#{1,6}\s` 开头的行为 ATX 标题；`#A`、`####### A` 不算标题。 */
function parseHeading(line: string): { level: number; title: string } | null {
  const match = /^(#{1,6})\s+(.*)$/.exec(line);
  if (!match) return null;
  let title = (match[2] ?? '').trim();
  // 去掉可选的结尾 # 序列（如 `## 标题 ##`），但保留 `C#` 这类无前置空白的井号
  title = title.replace(/\s+#+\s*$/, '').trim();
  return { level: match[1]!.length, title };
}

/**
 * 按标题切出小节：
 * - 标题路径通过层级栈维护，跳级标题（如 H1 直接到 H3）也能正确拼接；
 * - 每个标题的小节范围从其标题行到下一个同级或更高级标题的前一行；
 * - 标题的直接正文到下一个任意级别标题的前一行为止，子标题内容归属子小节。
 */
function collectMarkdownSections(lines: string[]): MarkdownSection[] {
  const totalLines = lines.length;
  const headings: MarkdownHeading[] = [];
  for (let i = 0; i < lines.length; i++) {
    const parsed = parseHeading(lines[i]!);
    if (parsed) headings.push({ line: i + 1, level: parsed.level, title: parsed.title });
  }

  const sections: MarkdownSection[] = [];
  const firstHeadingLine = headings.length > 0 ? headings[0]!.line : totalLines + 1;
  // 第一个标题之前的内容作为无标题前导小节；sectionStart 取文件第一行
  if (firstHeadingLine > 1) {
    const preambleEnd = Math.min(firstHeadingLine - 1, totalLines);
    if (preambleEnd >= 1) {
      sections.push({
        heading: '',
        bodyStart: 1,
        bodyEnd: preambleEnd,
        sectionStart: 1,
        sectionEnd: preambleEnd,
      });
    }
  }

  const stack: Array<{ level: number; title: string }> = [];
  for (let i = 0; i < headings.length; i++) {
    const heading = headings[i]!;
    while (stack.length > 0 && stack[stack.length - 1]!.level >= heading.level) {
      stack.pop();
    }
    stack.push({ level: heading.level, title: heading.title });
    const headingPath = stack
      .map((item) => item.title)
      .filter((title) => title.length > 0)
      .join(' > ');

    const nextAnyHeadingLine = i + 1 < headings.length ? headings[i + 1]!.line : totalLines + 1;
    let sectionEnd = totalLines;
    for (let j = i + 1; j < headings.length; j++) {
      if (headings[j]!.level <= heading.level) {
        sectionEnd = headings[j]!.line - 1;
        break;
      }
    }
    sections.push({
      heading: headingPath,
      bodyStart: heading.line + 1,
      bodyEnd: nextAnyHeadingLine - 1,
      sectionStart: heading.line,
      sectionEnd,
    });
  }
  return sections;
}

const CJK_TERMINATORS = new Set(['。', '！', '？', '；']);
const ASCII_TERMINATORS = new Set(['.', '!', '?', ';']);
const CLOSING_MARKS = new Set(['”', '’', '"', "'", '）', ')', ']', '】', '》', '」', '』']);

function isWhitespaceChar(ch: string): boolean {
  return /\s/.test(ch);
}

function isTerminator(ch: string): boolean {
  return ch === '\n' || CJK_TERMINATORS.has(ch) || ASCII_TERMINATORS.has(ch);
}

/**
 * 判断某个终止符是否构成句子边界：
 * - 中文句末标点和换行总是边界；
 * - 英文 . ! ? ; 仅在后面是空白、结尾、闭括号/引号或另一个终止符时才是边界，
 *   避免把 3.14、foo.bar 之类的片段切开。
 */
function isSentenceBoundary(text: string, index: number, ch: string): boolean {
  if (ch === '\n') return true;
  if (CJK_TERMINATORS.has(ch)) return true;
  const next = text[index + 1];
  if (next === undefined) return true;
  if (isWhitespaceChar(next)) return true;
  if (isTerminator(next)) return true;
  if (CLOSING_MARKS.has(next)) return true;
  return false;
}

/**
 * 把段落切成原始句子区间：边界后的连续终止符、闭括号/引号和空白都归入前一句，
 * 这样下一句总是从非空白字符开始，后续按 trim 后的区间建原子即可保持原文与行号一致。
 */
function splitSentenceRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let segStart = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (isTerminator(ch) && isSentenceBoundary(text, i, ch)) {
      let j = i + 1;
      while (j < text.length && isTerminator(text[j]!)) j++;
      while (j < text.length && CLOSING_MARKS.has(text[j]!)) j++;
      while (j < text.length && isWhitespaceChar(text[j]!)) j++;
      ranges.push([segStart, j]);
      segStart = j;
      i = j;
    } else {
      i++;
    }
  }
  if (segStart < text.length) ranges.push([segStart, text.length]);
  return ranges;
}

/** 对超过上限的单句做硬切；仅在切断点位于 UTF-16 代理对中间时调整边界，避免产生乱码。 */
function hardSplitRange(text: string, start: number, end: number, maxChars: number): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let pos = start;
  while (pos < end) {
    let cut = Math.min(pos + maxChars, end);
    if (cut < end && cut > pos) {
      const prev = text.charCodeAt(cut - 1);
      const next = text.charCodeAt(cut);
      const isHigh = prev >= 0xd800 && prev <= 0xdbff;
      const isLow = next >= 0xdc00 && next <= 0xdfff;
      if (isHigh && isLow) {
        // 尽量退一格；maxChars 为 1 时无法退，只能把整个代理对放进同一块
        cut = cut - 1 > pos ? cut - 1 : cut + 1;
      }
    }
    ranges.push([pos, cut]);
    pos = cut;
  }
  return ranges;
}

/**
 * 把段落文本的原始区间列表转为原子：去掉首尾空白，区间之间的原始空白作为下一个原子的
 * sepBefore，因此拼接后能还原段落文本，同时每个原子的起止行严格对应原文。
 */
function appendRangeAtoms(
  atoms: Atom[],
  text: string,
  paragraphStartLine: number,
  rawRanges: Array<[number, number]>,
  firstSep: string,
): void {
  let previousEnd = -1;
  let cursorLine = paragraphStartLine;
  let scanned = 0;
  const lineAt = (offset: number): number => {
    while (scanned < offset) {
      if (text.charCodeAt(scanned) === 10) cursorLine++;
      scanned++;
    }
    return cursorLine;
  };

  for (const [rawStart, rawEnd] of rawRanges) {
    let start = rawStart;
    let end = rawEnd;
    while (start < end && isWhitespaceChar(text[start]!)) start++;
    while (end > start && isWhitespaceChar(text[end - 1]!)) end--;
    if (start >= end) continue;

    const sepBefore = previousEnd < 0 ? firstSep : text.slice(previousEnd, start);
    const atomText = text.slice(start, end);
    atoms.push({
      text: atomText,
      startLine: lineAt(start),
      endLine: lineAt(end - 1),
      sepBefore,
    });
    previousEnd = end;
  }
}

interface Paragraph {
  text: string;
  startLine: number;
  endLine: number;
}

/** 把一个小节范围内的正文行按空行分组成段落。 */
function collectParagraphs(lines: string[], bodyStart: number, bodyEnd: number): Paragraph[] {
  if (bodyStart > bodyEnd) return [];
  const paragraphs: Paragraph[] = [];
  let current: Array<{ lineNo: number; text: string }> = [];
  const flush = (): void => {
    if (current.length === 0) return;
    paragraphs.push({
      text: current.map((item) => item.text).join('\n'),
      startLine: current[0]!.lineNo,
      endLine: current[current.length - 1]!.lineNo,
    });
    current = [];
  };
  for (let lineNo = bodyStart; lineNo <= bodyEnd; lineNo++) {
    const text = lines[lineNo - 1] ?? '';
    if (text.trim() === '') {
      flush();
    } else {
      current.push({ lineNo, text });
    }
  }
  flush();
  return paragraphs;
}

/** 将一个小节正文转换为原子序列。 */
function buildMarkdownAtoms(lines: string[], section: MarkdownSection, maxChunkChars: number): Atom[] {
  const paragraphs = collectParagraphs(lines, section.bodyStart, section.bodyEnd);
  const atoms: Atom[] = [];
  for (const paragraph of paragraphs) {
    const firstSep = atoms.length === 0 ? '' : '\n\n';
    if (paragraph.text.length <= maxChunkChars) {
      // 整段不超过上限：直接作为一个原子，保留段内换行与空白
      atoms.push({
        text: paragraph.text,
        startLine: paragraph.startLine,
        endLine: paragraph.endLine,
        sepBefore: firstSep,
      });
      continue;
    }
    // 超长段落：先按句子切，再把单句超上限的部分硬切
    const sentenceRanges = splitSentenceRanges(paragraph.text);
    const ranges: Array<[number, number]> = [];
    for (const [rawStart, rawEnd] of sentenceRanges) {
      let start = rawStart;
      let end = rawEnd;
      while (start < end && isWhitespaceChar(paragraph.text[start]!)) start++;
      while (end > start && isWhitespaceChar(paragraph.text[end - 1]!)) end--;
      if (start >= end) continue;
      if (end - start <= maxChunkChars) {
        ranges.push([start, end]);
      } else {
        ranges.push(...hardSplitRange(paragraph.text, start, end, maxChunkChars));
      }
    }
    appendRangeAtoms(atoms, paragraph.text, paragraph.startLine, ranges, firstSep);
  }
  return atoms;
}

/** Markdown 分块主函数；自动统一换行符，行号按逻辑行计算。 */
export function chunkMarkdown(content: string, options: ChunkOptions): RawChunk[] {
  const lines = getLogicalLines(normalizeNewlines(content));
  if (lines.length === 0) return [];
  const sections = collectMarkdownSections(lines);
  const chunks: RawChunk[] = [];

  for (const section of sections) {
    const atoms = buildMarkdownAtoms(lines, section, options.maxChunkChars);
    if (atoms.length === 0) continue;
    // 重叠只发生在同一小节的原子流内，不会跨小节
    for (const packed of packAtoms(atoms, options)) {
      const contentText = section.heading ? `${section.heading}\n${packed.body}` : packed.body;
      chunks.push({
        startLine: packed.startLine,
        endLine: packed.endLine,
        sectionStart: section.sectionStart,
        sectionEnd: section.sectionEnd,
        heading: section.heading,
        content: contentText,
      });
    }
  }
  return chunks;
}

// ---------------------------------------------------------------------------
// 代码 / 纯文本分块
// ---------------------------------------------------------------------------

interface SourceLine {
  lineNo: number;
  text: string;
}

interface TextBlock {
  lines: SourceLine[];
  text: string;
}

interface DisplayChunk {
  body: string;
  /** 本块展示的所有源码行（含重叠行），用于计算下一块的行级重叠与起止行号 */
  lines: SourceLine[];
}

/** 按空行把非空行分组为块；空行本身不进入块内容，块之间统一用空行分隔。 */
function collectTextBlocks(lines: string[]): TextBlock[] {
  const blocks: TextBlock[] = [];
  let current: SourceLine[] = [];
  const flush = (): void => {
    if (current.length === 0) return;
    blocks.push({ lines: current, text: current.map((line) => line.text).join('\n') });
    current = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]!;
    if (text.trim() === '') {
      flush();
    } else {
      current.push({ lineNo: i + 1, text });
    }
  }
  flush();
  return blocks;
}

/**
 * 从上一块展示的行中选取尾部若干整行作为重叠：
 * - 总长度尽量不超过 maxChars；
 * - 若最后一行本身超预算且前面还有行，仍纳入这一行（按整行对齐，宁可略超）；
 * - 若上一块只有一行且它超预算，则不重叠，避免整块重复。
 */
function chooseLineOverlap(prevLines: SourceLine[], maxChars: number): { lines: SourceLine[]; text: string } | null {
  if (maxChars <= 0 || prevLines.length === 0) return null;
  const picked: SourceLine[] = [];
  let total = 0;
  for (let i = prevLines.length - 1; i >= 0; i--) {
    const line = prevLines[i]!;
    const add = line.text.length + (picked.length > 0 ? 1 : 0);
    if (total + add > maxChars) {
      if (picked.length === 0 && i > 0) {
        picked.unshift(line);
      }
      break;
    }
    picked.unshift(line);
    total += add;
    if (total >= maxChars) break;
  }
  if (picked.length === 0) return null;
  return { lines: picked, text: picked.map((line) => line.text).join('\n') };
}

/** 代码/纯文本分块主函数；自动统一换行符，行号按逻辑行计算。 */
export function chunkPlainText(content: string, options: ChunkOptions): RawChunk[] {
  const lines = getLogicalLines(normalizeNewlines(content));
  if (lines.length === 0) return [];
  const totalLines = lines.length;
  const blocks = collectTextBlocks(lines);
  if (blocks.length === 0) return [];

  const { maxChunkChars, chunkOverlap } = options;
  const chunks: RawChunk[] = [];
  let prevChunk: DisplayChunk | null = null;

  const emit = (body: string, displayLines: SourceLine[]): void => {
    const first = displayLines[0]!;
    const last = displayLines[displayLines.length - 1]!;
    chunks.push({
      startLine: first.lineNo,
      endLine: last.lineNo,
      sectionStart: 1,
      sectionEnd: totalLines,
      heading: '',
      content: body,
    });
    prevChunk = { body, lines: displayLines };
  };

  // 普通段落（整块 ≤ 上限）的待合并状态
  let pendingBlocks: TextBlock[] = [];
  let pendingText = '';
  let pendingOverlap: { lines: SourceLine[]; text: string } | null = null;
  let pendingBudget = maxChunkChars;

  const startPending = (block: TextBlock): void => {
    pendingBlocks = [block];
    pendingText = block.text;
    pendingOverlap = prevChunk ? chooseLineOverlap(prevChunk.lines, chunkOverlap) : null;
    const separateLen = pendingOverlap ? pendingOverlap.text.length + 2 : 0;
    pendingBudget = Math.max(1, maxChunkChars - separateLen);
  };

  const flushPending = (): void => {
    if (pendingBlocks.length === 0) return;
    const newLines = pendingBlocks.flatMap((block) => block.lines);
    const overlap = pendingOverlap;
    const body = overlap ? `${overlap.text}\n\n${pendingText}` : pendingText;
    const displayLines = overlap ? [...overlap.lines, ...newLines] : newLines;
    emit(body, displayLines);
    pendingBlocks = [];
    pendingText = '';
    pendingOverlap = null;
  };

  /**
   * 处理超过上限的大块：按整行滑窗切分。
   * - 每个窗口（除单行即超限的情况外）由上一窗口尾部若干整行 + 新行组成；
   * - 滑窗保证下一窗口起点至少前进一行，不会死循环；
   * - 首窗口可带上一块的整行重叠，使相邻块之间也有重叠。
   */
  const emitOversizedBlock = (block: TextBlock): void => {
    const blockLines = block.lines;
    const n = blockLines.length;
    let start = 0;
    const externalPrefix = prevChunk ? chooseLineOverlap(prevChunk.lines, chunkOverlap) : null;

    while (start < n) {
      const prefix = start === 0 ? externalPrefix : null;
      const prefixLen = prefix ? prefix.text.length + 2 : 0; // 含块间空行分隔符
      const budget = Math.max(1, maxChunkChars - prefixLen);

      let end = start;
      let len = 0;
      while (end < n) {
        const lineLen = blockLines[end]!.text.length;
        const add = (end === start ? 0 : 1) + lineLen;
        // 窗口第一行总是纳入（即使单行超限，也不切断行）
        if (end > start && len + add > budget) break;
        len += add;
        end++;
        if (len >= budget) break;
      }

      const newLines = blockLines.slice(start, end);
      const joined = newLines.map((line) => line.text).join('\n');
      if (prefix) {
        emit(`${prefix.text}\n\n${joined}`, [...prefix.lines, ...newLines]);
      } else {
        emit(joined, newLines);
      }

      if (end >= n) break;

      // 计算下一窗口的整行重叠：至少 1 行，最多留出窗口首行不重叠；预算按字符数向上取整到整行
      let overlapCount = 0;
      if (chunkOverlap > 0 && end - start > 1) {
        overlapCount = 1;
        let overlapLen = blockLines[end - 1]!.text.length;
        for (let j = end - 2; j > start && overlapLen < chunkOverlap; j--) {
          const add = blockLines[j]!.text.length + 1;
          if (overlapLen + add > chunkOverlap) break;
          overlapLen += add;
          overlapCount++;
        }
      }
      // overlapCount <= end - start - 1，因此下一窗口起点严格大于当前起点
      start = end - overlapCount;
    }
  };

  for (const block of blocks) {
    if (block.text.length > maxChunkChars) {
      flushPending();
      emitOversizedBlock(block);
    } else if (pendingBlocks.length === 0) {
      startPending(block);
    } else if (pendingText.length + 2 + block.text.length <= pendingBudget) {
      pendingBlocks.push(block);
      pendingText += `\n\n${block.text}`;
    } else {
      flushPending();
      startPending(block);
    }
  }
  flushPending();
  return chunks;
}
