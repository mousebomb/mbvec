/**
 * 文件发现：向上层查找工作区之后，按 .gitignore（含嵌套 .gitignore）、
 * 硬编码生成目录、扩展名过滤待索引文件。文件内容是否可索引由索引器进一步判断。
 *
 * 安全性约定：
 * - .gitignore 存在但读取/解析失败时直接抛出错误并中止发现，按 fail-closed 处理；
 * - 扫描期间目录/文件出现非 ENOENT 错误（EACCES、EIO 等）时收集到 errors 并记录
 *   protectedRules，调用方必须判定本轮失败，且不得清理这些范围内的旧索引；
 * - 显式目标若经符号链接（无论是指向项目根外还是根内别名）或真实路径落在项目根外，一律拒绝。
 */

import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import ignore from 'ignore';

type IgnoreMatcher = ReturnType<typeof ignore>;

export interface DiscoveredFile {
  absPath: string;
  /** 相对项目根目录的 POSIX 路径 */
  relPath: string;
  mtimeMs: number;
  size: number;
}

/** 索引清理/保护范围：全项目、某个子目录或某个显式文件。 */
export interface ScopeRule {
  kind: 'all' | 'dir' | 'file';
  rel: string;
}

export interface DiscoveryResult {
  files: DiscoveredFile[];
  scopeRules: ScopeRule[];
  /** 扫描阶段遇到的非“不存在”错误（如 EACCES/EIO）；非空表示本轮扫描不完整、必须失败 */
  errors: string[];
  /** 因扫描错误导致状态不确定的路径范围：这些范围内的旧索引禁止清理 */
  protectedRules: ScopeRule[];
}

/** 常见生成/依赖目录，即使未被 .gitignore 忽略也直接跳过。 */
export const HARD_EXCLUDED_DIRS = new Set([
  '.vec',
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  '.angular',
  '.cache',
  '.turbo',
  '.parcel-cache',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.idea',
  '.vs',
  '.gradle',
  'target',
  'vendor',
  'bower_components',
]);

const HARD_EXCLUDED_FILES = new Set(['.DS_Store', 'Thumbs.db']);

interface MatcherFrame {
  /** 该 .gitignore 所在目录相对项目根的 POSIX 路径（根目录为空字符串） */
  dirRel: string;
  matcher: IgnoreMatcher;
}

interface ScanContext {
  rootAbs: string;
  extSet: Set<string>;
  fileMap: Map<string, DiscoveredFile>;
  errors: string[];
  protectedRules: ScopeRule[];
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

function describeFsError(error: unknown): string {
  if (error instanceof Error) {
    const code = getErrorCode(error);
    if (code && !error.message.startsWith(`${code}:`)) {
      return `${code}: ${error.message}`;
    }
    return error.message;
  }
  return String(error);
}

/** base 与 candidate 均为绝对路径；判断 candidate 是否位于 base 之外（含同级前缀相同的情况）。 */
function isOutside(base: string, candidate: string): boolean {
  const rel = path.relative(base, candidate);
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

/**
 * 读取指定目录的 .gitignore 并构造 matcher。
 * - 文件不存在（ENOENT）才返回 null；
 * - 存在但不可读、不是普通文件、符号链接失效或解析失败时抛出中文错误，
 *   不允许把“读不到忽略规则”当成“没有忽略规则”继续扫描。
 */
function readGitignoreMatcher(dirAbs: string): IgnoreMatcher | null {
  const file = path.join(dirAbs, '.gitignore');
  let lstat;
  try {
    lstat = lstatSync(file);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return null;
    throw new Error(
      `无法读取忽略规则 ${file}：${describeFsError(error)}。` +
        `为避免把本应被忽略的文件加入索引，已中止扫描`,
    );
  }

  let stat = lstat;
  if (lstat.isSymbolicLink()) {
    try {
      stat = statSync(file);
    } catch (error) {
      throw new Error(
        `无法读取忽略规则 ${file}（符号链接失效）：${describeFsError(error)}。` +
          `为避免把本应被忽略的文件加入索引，已中止扫描`,
      );
    }
  }
  if (!stat.isFile()) {
    throw new Error(
      `无法读取忽略规则 ${file}：不是普通文件。` +
        `为避免把本应被忽略的文件加入索引，已中止扫描`,
    );
  }

  let content: string;
  try {
    content = readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(
      `无法读取忽略规则 ${file}：${describeFsError(error)}。` +
        `为避免把本应被忽略的文件加入索引，已中止扫描`,
    );
  }
  try {
    return ignore().add(content);
  } catch (error) {
    throw new Error(`解析忽略规则 ${file} 失败：${describeFsError(error)}。已中止扫描`);
  }
}

/** 收集从项目根到 dirAbs（含）路径上每一级目录的 .gitignore。 */
function buildMatcherStack(rootAbs: string, dirAbs: string): MatcherFrame[] {
  const stack: MatcherFrame[] = [];
  const rel = path.relative(rootAbs, dirAbs);
  const segments = rel && rel !== '.' ? rel.split(path.sep) : [];

  const rootMatcher = readGitignoreMatcher(rootAbs);
  if (rootMatcher) stack.push({ dirRel: '', matcher: rootMatcher });

  let currentAbs = rootAbs;
  let currentRel = '';
  for (const segment of segments) {
    currentAbs = path.join(currentAbs, segment);
    currentRel = currentRel ? `${currentRel}/${segment}` : segment;
    const matcher = readGitignoreMatcher(currentAbs);
    if (matcher) stack.push({ dirRel: currentRel, matcher });
  }
  return stack;
}

/**
 * 按 git 的层叠语义判断路径是否被忽略：
 * 从根到最近的 .gitignore 依次测试，后面的规则可以覆盖前面的结果（如 !keep.md）。
 */
function isIgnoredByStack(stack: MatcherFrame[], relPath: string, isDirectory: boolean): boolean {
  let ignored = false;
  for (const frame of stack) {
    const relToFrame = frame.dirRel ? path.posix.relative(frame.dirRel, relPath) : relPath;
    if (!relToFrame || relToFrame.startsWith('..')) continue;
    const target = isDirectory ? `${relToFrame.replace(/\/+$/, '')}/` : relToFrame;
    const result = frame.matcher.test(target);
    if (result.ignored) {
      ignored = true;
    } else if (result.unignored) {
      ignored = false;
    }
  }
  return ignored;
}

/** 记录扫描错误，并把对应路径加入“禁止清理”的保护范围。 */
function recordScanError(ctx: ScanContext, rel: string, isDirectory: boolean, message: string): void {
  ctx.errors.push(message);
  if (rel === '') {
    ctx.protectedRules.push({ kind: 'all', rel: '' });
  } else {
    ctx.protectedRules.push({ kind: isDirectory ? 'dir' : 'file', rel });
  }
}

/** 递归扫描目录；父级 matcher 栈由调用方提供，本函数进入目录后再叠加自身的 .gitignore。 */
function scanDirectory(
  ctx: ScanContext,
  dirAbs: string,
  dirRel: string,
  parentStack: MatcherFrame[],
): void {
  // 先读目录：目录本身不可读（EACCES 等）应记为扫描错误并保护其范围；
  // 目录在扫描期间消失（ENOENT）则视为不存在，可安全清理旧索引。
  let entries;
  try {
    entries = readdirSync(dirAbs, { withFileTypes: true });
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return;
    recordScanError(ctx, dirRel, true, `无法读取目录 ${dirRel || '.'}：${describeFsError(error)}`);
    return;
  }

  // 目录可读后读取其 .gitignore；失败直接抛出并中止整个发现流程（fail-closed）
  const localMatcher = readGitignoreMatcher(dirAbs);
  const stack = localMatcher ? [...parentStack, { dirRel, matcher: localMatcher }] : parentStack;
  entries.sort((a, b) => compareStrings(a.name, b.name));

  for (const entry of entries) {
    // 常规遍历不跟随符号链接，避免循环与越界读取
    if (entry.isSymbolicLink()) continue;
    const rel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
    const abs = path.join(dirAbs, entry.name);

    if (entry.isDirectory()) {
      if (HARD_EXCLUDED_DIRS.has(entry.name)) continue;
      if (isIgnoredByStack(stack, rel, true)) continue;
      scanDirectory(ctx, abs, rel, stack);
    } else if (entry.isFile()) {
      if (HARD_EXCLUDED_FILES.has(entry.name)) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!ctx.extSet.has(ext)) continue;
      if (isIgnoredByStack(stack, rel, false)) continue;
      try {
        const stat = statSync(abs);
        ctx.fileMap.set(rel, { absPath: abs, relPath: rel, mtimeMs: stat.mtimeMs, size: stat.size });
      } catch (error) {
        if (getErrorCode(error) === 'ENOENT') {
          // 文件在扫描期间被删除：按不存在处理
          continue;
        }
        recordScanError(ctx, rel, false, `无法读取文件信息 ${rel}：${describeFsError(error)}`);
      }
    }
  }
}

function toPosix(rel: string): string {
  return rel.split(path.sep).join('/');
}

function hasHardExcludedAncestor(relPosix: string): boolean {
  const segments = relPosix.split('/');
  // 最后一段是文件/目标目录本身时，是否硬排除由调用方另行判断
  return segments.slice(0, -1).some((segment) => HARD_EXCLUDED_DIRS.has(segment));
}

/**
 * 检查项目根以下到 target 的每一级路径分量是否包含符号链接。
 * 根目录自身之上的符号链接（例如 /tmp -> /private/tmp）不在此检查范围。
 */
function assertNoSymlinkComponentBelowRoot(rootAbs: string, targetAbs: string, rawTarget: string): void {
  const rel = path.relative(rootAbs, targetAbs);
  if (!rel || rel === '.' || isOutside(rootAbs, targetAbs)) return;
  const segments = rel.split(path.sep);
  let current = rootAbs;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch {
      // 不存在等异常会由调用方前面的 lstat/realpath 检查报出
      return;
    }
    if (stat.isSymbolicLink()) {
      const linkRel = toPosix(path.relative(rootAbs, current));
      throw new Error(
        `不支持通过符号链接路径索引：${rawTarget}（${linkRel} 是符号链接）。` +
          `请改为索引符号链接指向的真实路径（该真实路径必须位于项目根目录内）`,
      );
    }
  }
}

/**
 * 发现待扫描文件。
 * @param rootAbs 项目根绝对路径
 * @param targetAbs 已解析的绝对目标路径（默认整个项目根）
 * @param includeExts 允许的扩展名（带点、小写）
 * @returns 发现结果；扫描期间的非 ENOENT 错误在 errors 中返回，对应范围记录在 protectedRules
 * @throws 目标不存在、不在项目根内、经符号链接或 .gitignore 读取失败时抛出中文错误
 */
export function discoverFiles(rootAbs: string, targetAbs: string[], includeExts: string[]): DiscoveryResult {
  const root = path.resolve(rootAbs);
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch (error) {
    throw new Error(`无法解析项目根目录真实路径 ${root}：${describeFsError(error)}`);
  }

  const extSet = new Set(includeExts.map((ext) => ext.toLowerCase()));
  const ctx: ScanContext = {
    rootAbs: root,
    extSet,
    fileMap: new Map(),
    errors: [],
    protectedRules: [],
  };
  const scopeRules: ScopeRule[] = [];
  let scopeAll = false;

  for (const rawTarget of targetAbs) {
    const target = path.resolve(rawTarget);
    if (isOutside(root, target)) {
      throw new Error(`路径不在项目根目录内：${rawTarget}（项目根：${root}）`);
    }

    let lstat;
    try {
      lstat = lstatSync(target);
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') {
        throw new Error(`路径不存在：${rawTarget}`);
      }
      throw new Error(`无法访问路径 ${rawTarget}：${describeFsError(error)}`);
    }
    if (lstat.isSymbolicLink()) {
      throw new Error(`不支持索引符号链接：${rawTarget}`);
    }

    // 解析真实路径：拦截“中间目录是符号链接，最终文件看似在根内”的越界情况
    let realTarget: string;
    try {
      realTarget = realpathSync(target);
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') {
        throw new Error(`路径不存在：${rawTarget}`);
      }
      throw new Error(`无法解析路径真实位置 ${rawTarget}：${describeFsError(error)}`);
    }
    if (isOutside(realRoot, realTarget)) {
      throw new Error(
        `路径的真实位置在项目根目录之外（可能经过符号链接）：${rawTarget} -> ${realTarget}` +
          `（项目根真实路径：${realRoot}），已拒绝索引`,
      );
    }
    // 真实路径在根内也不允许通过根内的符号链接别名重复索引
    assertNoSymlinkComponentBelowRoot(root, target, rawTarget);

    const rel = path.relative(root, target);
    const relPosix = rel === '' ? '' : toPosix(rel);

    if (lstat.isDirectory()) {
      if (relPosix === '') {
        scopeAll = true;
        scanDirectory(ctx, root, '', []);
        continue;
      }
      scopeRules.push({ kind: 'dir', rel: relPosix });
      // 硬排除目录及其内部不再扫描
      if (relPosix.split('/').some((segment) => HARD_EXCLUDED_DIRS.has(segment))) continue;
      // 仅用父级 matcher 判断目标目录自身是否被忽略；其内部 .gitignore 在 scanDirectory 中加载
      const parentStack = buildMatcherStack(root, path.dirname(target));
      if (isIgnoredByStack(parentStack, relPosix, true)) continue;
      scanDirectory(ctx, target, relPosix, parentStack);
      continue;
    }

    if (lstat.isFile()) {
      scopeRules.push({ kind: 'file', rel: relPosix });
      if (hasHardExcludedAncestor(relPosix)) continue;
      if (HARD_EXCLUDED_FILES.has(path.basename(target))) continue;
      if (!extSet.has(path.extname(target).toLowerCase())) continue;
      const parentStack = buildMatcherStack(root, path.dirname(target));
      if (isIgnoredByStack(parentStack, relPosix, false)) continue;
      try {
        const stat = statSync(target);
        ctx.fileMap.set(relPosix, {
          absPath: target,
          relPath: relPosix,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
        });
      } catch (error) {
        if (getErrorCode(error) === 'ENOENT') {
          throw new Error(`路径不存在：${rawTarget}`);
        }
        throw new Error(`无法读取文件信息 ${rawTarget}：${describeFsError(error)}`);
      }
      continue;
    }

    // 设备文件、FIFO 等一律跳过
  }

  if (scopeAll) {
    scopeRules.length = 0;
    scopeRules.push({ kind: 'all', rel: '' });
  }

  const files = [...ctx.fileMap.values()].sort((a, b) => compareStrings(a.relPath, b.relPath));
  return { files, scopeRules, errors: ctx.errors, protectedRules: ctx.protectedRules };
}

/** 判断某个已索引文件路径是否属于给定范围规则（用于清理与保护判断）。 */
export function isPathInScope(relPath: string, rules: ScopeRule[]): boolean {
  for (const rule of rules) {
    if (rule.kind === 'all') return true;
    if (rule.kind === 'file' && relPath === rule.rel) return true;
    if (rule.kind === 'dir' && (relPath === rule.rel || relPath.startsWith(`${rule.rel}/`))) return true;
  }
  return false;
}
