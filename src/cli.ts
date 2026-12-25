#!/usr/bin/env node
/**
 * mbvec 命令行入口。
 * 可直接由 Node.js v24 运行（原生 TypeScript type stripping），无需构建步骤。
 */

import { readFileSync } from 'node:fs';
import { loadConfig } from './config.ts';
import { OllamaEmbedder } from './embedder.ts';
import { indexProject } from './indexer.ts';
import { searchProject } from './search.ts';
import { getStatus, type StatusInfo } from './status.ts';
import { AGENT_SKILL_DIRS, formatInstallResults, installSkill } from './skill.ts';
import { initWorkspace, requireWorkspace } from './workspace.ts';
import type { IndexSummary, SearchResult } from './types.ts';

class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

const HELP_TEXT = `mbvec — 项目内本地语义检索 CLI

用法：
  mbvec init                         在当前项目（或父级工作区）初始化 .vec/ 与配置
  mbvec index [路径...]              增量建立索引；默认整个项目，也可指定子目录或文件
  mbvec search <查询内容> [选项]     自然语言语义检索
  mbvec status [--json]              查看项目根、索引大小与配置
  mbvec install-skill [选项]         把内置 agent 技能安装到本机全局技能目录
  mbvec --help | --version

检索选项：
  --top N      返回前 N 条结果（默认 8）
  --json       输出 JSON 数组，字段：path, startLine, endLine, sectionStart, sectionEnd, heading, score, snippet

技能安装选项（install-skill）：
  --agent <名>   目标 agent：opencode、claude、codex、agents，或 all / auto（可重复）
                 默认 auto：安装到本机已存在的 agent 技能目录
  --dir <目录>   额外的自定义技能根目录（技能会放到 <目录>/mbvec/）
  --json         输出 JSON 结果

示例：
  mbvec init
  mbvec index
  mbvec search "如何配置 Ollama 地址" --top 5
  mbvec search "部署流程" --json
  mbvec status
  mbvec install-skill --agent opencode

安装与接入 agent：
  在 mbvec 仓库目录执行 npm run setup：自动 npm link 并安装技能；也可分步执行
  npm link 与 mbvec install-skill。

说明：
  - 依赖本机 Ollama 与嵌入模型（默认 qwen3-embedding:0.6b，1024 维）
  - 索引保存在项目根的 .vec/index.db；配置在 .vec/config.json
  - 更换模型或维度后需删除 .vec/ 重新 init 和 index
`;

function getVersion(): string {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version : '0.1.0';
  } catch {
    return '0.1.0';
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatInit(result: ReturnType<typeof initWorkspace>): string {
  const vecStatus = result.createdVec ? '已创建' : '已存在';
  const configStatus = result.createdConfig ? '已创建默认配置' : '已存在，保持不变';
  const gitignoreStatus =
    result.gitignoreAction === 'created'
      ? '已创建并写入 .vec/'
      : result.gitignoreAction === 'appended'
        ? '已追加 .vec/'
        : '已包含 .vec/，未改动';
  return [
    `项目根: ${result.root}`,
    `.vec 目录: ${result.vecDir}（${vecStatus}）`,
    `配置文件: ${result.vecDir}/config.json（${configStatus}）`,
    `.gitignore: ${result.gitignorePath}（${gitignoreStatus}）`,
    '初始化完成。下一步：运行 mbvec index 建立索引。',
  ].join('\n');
}

function formatIndexSummary(summary: IndexSummary, root: string): string {
  const hasScanErrors = summary.scanErrors.length > 0;
  const headline = summary.aborted
    ? '索引中止（已完成的文件已保留，可修复问题后重新运行 mbvec index 继续）'
    : summary.failedFiles > 0 || hasScanErrors
      ? '索引未完全成功（已完成的文件已保留，扫描错误范围保留旧索引；修复问题后重新运行 mbvec index）'
      : '索引完成';
  const lines = [
    `${headline}：${root}`,
    `  扫描文件数: ${summary.scannedFiles}`,
    `  变更文件数: ${summary.changedFiles}`,
    `  删除文件数: ${summary.deletedFiles}（清理旧块 ${summary.deletedChunks}）`,
    `  块数: ${summary.totalChunks}`,
    `  新增嵌入: ${summary.newEmbeddings}`,
    `  复用嵌入: ${summary.reusedEmbeddings}`,
    `  失败数: ${summary.failedFiles} 个文件 / ${summary.failedChunks} 个块`,
  ];
  if (summary.skippedFiles > 0) {
    lines.push(`  跳过文件数: ${summary.skippedFiles}（超过大小上限或包含 NUL 字节）`);
  }
  if (hasScanErrors) {
    lines.push(`  扫描错误数: ${summary.scanErrors.length}（相关范围已保留旧索引，不执行清理）`);
  }
  return lines.join('\n');
}

function formatSearchResults(results: SearchResult[]): string {
  if (results.length === 0) return '没有找到结果。';
  const blocks: string[] = [];
  results.forEach((result, index) => {
    const heading = result.heading || '（无标题）';
    blocks.push(
      `${index + 1}. 分数 ${result.score.toFixed(4)} | ${result.path}:${result.startLine}-${result.endLine} | ` +
        `小节 ${result.sectionStart}-${result.sectionEnd} | 标题: ${heading}\n   ${result.snippet}`,
    );
  });
  return blocks.join('\n');
}

function formatStatus(info: StatusInfo): string {
  const lines: string[] = [];
  lines.push(`项目根: ${info.root}`);
  lines.push(`.vec 目录: ${info.vecDir}`);
  lines.push(`索引库: ${info.dbPath}（${info.dbExists ? '存在' : '不存在'}）`);
  lines.push(
    `索引大小: ${formatBytes(info.indexSizeBytes)}（index.db: ${formatBytes(info.dbSizeBytes)}，WAL: ${formatBytes(info.walSizeBytes)}）`,
  );
  lines.push(`文件数: ${info.files}`);
  lines.push(`块数: ${info.chunks}`);
  lines.push(`嵌入模型（当前配置）: ${info.model}`);
  lines.push(`嵌入模型（索引记录）: ${info.indexedModel ?? '未建立索引'}`);
  lines.push(`向量维度（当前配置）: ${info.dimension}`);
  lines.push(`向量维度（索引记录）: ${info.indexedDimension ?? '未建立索引'}`);
  if (info.indexed) {
    lines.push(`配置一致性: ${info.compatible ? '一致' : '不一致（模型/维度/schema 与索引记录冲突，需改回配置或删除 .vec 重建）'}`);
    lines.push(
      `分块配置指纹: ${info.configFingerprintMatched ? '与索引一致' : '已变化（重新运行 mbvec index 会重新分块并尽量复用向量）'}`,
    );
  } else {
    lines.push('索引状态: 尚未建立索引，运行 mbvec index 建立');
  }
  lines.push('配置:');
  lines.push(`  ollamaUrl: ${info.config.ollamaUrl}`);
  lines.push(`  model: ${info.config.model}`);
  lines.push(`  dimension: ${info.config.dimension}`);
  lines.push(`  batchSize: ${info.config.batchSize}`);
  lines.push(`  timeoutMs: ${info.config.timeoutMs}`);
  lines.push(`  maxFileBytes: ${info.config.maxFileBytes}`);
  lines.push(`  maxChunkChars: ${info.config.maxChunkChars}`);
  lines.push(`  chunkOverlap: ${info.config.chunkOverlap}`);
  lines.push(`  includeExts: (${info.config.includeExts.length} 个) ${info.config.includeExts.join(' ')}`);
  return lines.join('\n');
}

function parseSearchArgs(args: string[]): { query: string; top: number; json: boolean } {
  let top = 8;
  let json = false;
  const positional: string[] = [];
  let index = 0;
  while (index < args.length) {
    const arg = args[index]!;
    if (arg === '--json') {
      json = true;
      index++;
    } else if (arg === '--top') {
      const value = args[index + 1];
      if (value === undefined || !/^\d+$/.test(value)) {
        throw new UsageError('--top 后面需要一个大于 0 的整数');
      }
      top = Number(value);
      index += 2;
    } else if (arg.startsWith('--top=')) {
      const value = arg.slice('--top='.length);
      if (!/^\d+$/.test(value)) {
        throw new UsageError('--top 后面需要一个大于 0 的整数');
      }
      top = Number(value);
      index++;
    } else if (arg === '--') {
      positional.push(...args.slice(index + 1));
      break;
    } else if (arg.startsWith('-')) {
      throw new UsageError(`未知选项：${arg}`);
    } else {
      positional.push(arg);
      index++;
    }
  }
  if (!Number.isSafeInteger(top) || top < 1) {
    throw new UsageError('--top 必须是大于 0 的整数');
  }
  const query = positional.join(' ').trim();
  if (!query) {
    throw new UsageError('search 需要查询内容，例如：mbvec search "如何配置索引"');
  }
  return { query, top, json };
}

function parseStatusArgs(args: string[]): { json: boolean } {
  let json = false;
  for (const arg of args) {
    if (arg === '--json') {
      json = true;
    } else {
      throw new UsageError(`status 不支持的参数：${arg}`);
    }
  }
  return { json };
}

function parseIndexArgs(args: string[]): string[] {
  const targets: string[] = [];
  let afterSeparator = false;
  for (const arg of args) {
    if (!afterSeparator && arg === '--') {
      afterSeparator = true;
      continue;
    }
    if (!afterSeparator && arg.startsWith('-')) {
      throw new UsageError(`index 不支持的选项：${arg}`);
    }
    targets.push(arg);
  }
  return targets;
}

async function runInit(): Promise<number> {
  const result = initWorkspace(process.cwd());
  console.log(formatInit(result));
  return 0;
}

async function runIndex(args: string[]): Promise<number> {
  const targets = parseIndexArgs(args);
  const workspace = requireWorkspace(process.cwd());
  const config = loadConfig(workspace.vecDir);
  const embedder = new OllamaEmbedder(config, {
    onRetry: (message) => console.error(message),
  });
  const summary = await indexProject({
    workspace,
    config,
    embedder,
    cwd: process.cwd(),
    targets,
  });
  console.log(formatIndexSummary(summary, workspace.root));
  for (const message of summary.scanErrors) {
    console.error(`扫描错误：${message}`);
  }
  for (const message of summary.errors) {
    console.error(`错误：${message}`);
  }
  return summary.failedFiles > 0 || summary.scanErrors.length > 0 || summary.aborted ? 1 : 0;
}

async function runSearch(args: string[]): Promise<number> {
  const { query, top, json } = parseSearchArgs(args);
  const workspace = requireWorkspace(process.cwd());
  const config = loadConfig(workspace.vecDir);
  const embedder = new OllamaEmbedder(config, {
    onRetry: (message) => console.error(message),
  });
  const results = await searchProject({ workspace, config, embedder, query, top });
  if (json) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    console.log(formatSearchResults(results));
  }
  return 0;
}

async function runStatus(args: string[]): Promise<number> {
  const { json } = parseStatusArgs(args);
  const workspace = requireWorkspace(process.cwd());
  const config = loadConfig(workspace.vecDir);
  const info = getStatus(workspace, config);
  if (json) {
    console.log(JSON.stringify(info, null, 2));
  } else {
    console.log(formatStatus(info));
  }
  return 0;
}

interface InstallSkillArgs {
  agents: string[];
  dirs: string[];
  json: boolean;
}

function parseInstallSkillArgs(args: string[]): InstallSkillArgs {
  const parsed: InstallSkillArgs = { agents: [], dirs: [], json: false };
  let index = 0;
  while (index < args.length) {
    const arg = args[index]!;
    if (arg === '--json') {
      parsed.json = true;
      index++;
    } else if (arg === '--agent' || arg === '--dir') {
      const value = args[index + 1];
      if (value === undefined || value.startsWith('-')) {
        throw new UsageError(`${arg} 后面需要一个值`);
      }
      if (arg === '--agent') parsed.agents.push(value);
      else parsed.dirs.push(value);
      index += 2;
    } else if (arg.startsWith('--agent=') || arg.startsWith('--dir=')) {
      const value = arg.slice(arg.indexOf('=') + 1);
      if (!value) throw new UsageError(`${arg.slice(0, arg.indexOf('='))} 后面需要一个值`);
      if (arg.startsWith('--agent=')) parsed.agents.push(value);
      else parsed.dirs.push(value);
      index++;
    } else {
      throw new UsageError(`install-skill 不支持的参数：${arg}`);
    }
  }
  if (parsed.agents.some((name) => name !== 'all' && name !== 'auto' && !Object.hasOwn(AGENT_SKILL_DIRS, name))) {
    const supported = [...Object.keys(AGENT_SKILL_DIRS), 'all', 'auto'].join('、');
    throw new UsageError(`不支持的 --agent 取值，可选：${supported}`);
  }
  if (parsed.dirs.some((dir) => !dir.trim())) {
    throw new UsageError('--dir 不能为空');
  }
  return parsed;
}

async function runInstallSkill(args: string[]): Promise<number> {
  const parsed = parseInstallSkillArgs(args);
  // agents 与 dirs 都为空时由 skill.ts 按 auto 检测已存在的技能目录
  const results = installSkill({ agents: parsed.agents, dirs: parsed.dirs });
  if (parsed.json) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    console.log(formatInstallResults(results));
  }
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    console.log(HELP_TEXT);
    return 0;
  }
  if (command === '--version' || command === '-v' || command === '-V') {
    console.log(`mbvec ${getVersion()}`);
    return 0;
  }
  // 子命令后带 --help/-h 时同样展示帮助，便于查阅
  if (rest.includes('--help') || rest.includes('-h')) {
    console.log(HELP_TEXT);
    return 0;
  }
  switch (command) {
    case 'init':
      if (rest.length > 0) throw new UsageError(`init 不接受参数：${rest.join(' ')}`);
      return runInit();
    case 'index':
      return runIndex(rest);
    case 'search':
      return runSearch(rest);
    case 'status':
      return runStatus(rest);
    case 'install-skill':
      return runInstallSkill(rest);
    default:
      throw new UsageError(`未知命令：${command}`);
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  if (error instanceof UsageError) {
    console.error(`用法错误：${error.message}`);
    console.error('运行 mbvec --help 查看用法。');
    process.exitCode = 2;
  } else {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`错误：${message}`);
    process.exitCode = 1;
  }
}
