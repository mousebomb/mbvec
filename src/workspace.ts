/**
 * 工作区定位、初始化与 .gitignore 维护。
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Workspace } from './types.ts';
import { writeDefaultConfig } from './config.ts';

function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 从 startDir 向上查找包含 `.vec` 目录的项目根。
 * 这样在子目录中运行 index/search/status 时也能落到同一个工作区。
 */
export function findWorkspace(startDir: string): Workspace | null {
  let current = path.resolve(startDir);
  while (true) {
    const vecDir = path.join(current, '.vec');
    if (isDirectory(vecDir)) {
      return { root: current, vecDir };
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** 查找工作区，找不到时抛出带修复提示的错误。 */
export function requireWorkspace(startDir: string): Workspace {
  const workspace = findWorkspace(startDir);
  if (!workspace) {
    throw new Error('未找到 .vec 目录：当前目录及其父目录尚未初始化。请先在项目根目录运行 mbvec init');
  }
  return workspace;
}

/**
 * 确保项目根 `.gitignore` 包含 `.vec/`。
 * - 已有 `.gitignore`：缺少时先补换行再追加 `.vec/`，已有则不重复；
 * - 没有 `.gitignore`：创建并写入 `.vec/`；
 * - 幂等，重复执行不会改动文件。
 */
export function ensureGitignore(root: string): { gitignorePath: string; action: 'created' | 'appended' | 'present' } {
  const gitignorePath = path.join(root, '.gitignore');
  if (!existsSync(gitignorePath)) {
    writeFileSync(gitignorePath, '.vec/\n', 'utf8');
    return { gitignorePath, action: 'created' };
  }
  if (!statSync(gitignorePath).isFile()) {
    throw new Error(`${gitignorePath} 不是普通文件，无法写入 .vec/ 忽略规则`);
  }
  const content = readFileSync(gitignorePath, 'utf8');
  const alreadyIgnored = content.split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    return trimmed === '.vec/' || trimmed === '.vec' || trimmed === '/.vec/' || trimmed === '/.vec';
  });
  if (alreadyIgnored) {
    return { gitignorePath, action: 'present' };
  }
  let next = content;
  if (next.length > 0 && !next.endsWith('\n')) {
    next += '\n';
  }
  next += '.vec/\n';
  writeFileSync(gitignorePath, next, 'utf8');
  return { gitignorePath, action: 'appended' };
}

export interface InitResult {
  root: string;
  vecDir: string;
  createdVec: boolean;
  createdConfig: boolean;
  gitignorePath: string;
  gitignoreAction: 'created' | 'appended' | 'present';
}

/**
 * 初始化工作区。若当前目录或父目录已有 `.vec`，复用父级工作区根；
 * 否则以 cwd 作为新的项目根。已有配置不会被覆盖，保证幂等。
 */
export function initWorkspace(cwd: string): InitResult {
  const existing = findWorkspace(cwd);
  const root = existing ? existing.root : path.resolve(cwd);
  const vecDir = path.join(root, '.vec');
  if (existsSync(vecDir) && !isDirectory(vecDir)) {
    throw new Error(`${vecDir} 已存在但不是目录，无法初始化`);
  }
  const createdVec = !existsSync(vecDir);
  if (createdVec) {
    mkdirSync(vecDir, { recursive: true });
  }
  const createdConfig = writeDefaultConfig(vecDir);
  const { gitignorePath, action } = ensureGitignore(root);
  return { root, vecDir, createdVec, createdConfig, gitignorePath, gitignoreAction: action };
}
