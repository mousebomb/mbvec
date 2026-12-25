/**
 * 文件发现测试：.gitignore 层叠规则、硬排除目录、显式路径与清理范围。
 */

import assert from 'node:assert/strict';
import { chmodSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { discoverFiles, isPathInScope } from '../src/discovery.ts';
import { makeTempDir, removeDir, writeProjectFile } from './helpers.ts';

const EXTS = ['.md', '.ts', '.json'];

/** root 用户不受 chmod 000 限制，相关权限用例在 root 下跳过。 */
function isRootUser(): boolean {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

function restoreMode(target: string, mode: number): void {
  try {
    chmodSync(target, mode);
  } catch {
    // 文件/目录可能已被移除，清理阶段忽略
  }
}

test('发现文件：根/嵌套 .gitignore、否定规则、硬排除目录与扩展名过滤', () => {
  const root = makeTempDir('mbvec-discovery-');
  try {
    writeProjectFile(
      root,
      '.gitignore',
      ['ignored.md', 'ignored-dir/', '*.generated.md', ''].join('\n'),
    );
    writeProjectFile(root, 'keep.md', '# 保留\n');
    writeProjectFile(root, 'ignored.md', '# 忽略\n');
    writeProjectFile(root, 'ignored-dir/a.md', '# 目录被忽略\n');
    writeProjectFile(root, 'note.generated.md', '# 根规则忽略\n');
    writeProjectFile(root, 'docs/.gitignore', ['secret.md', '!keep.generated.md', ''].join('\n'));
    writeProjectFile(root, 'docs/keep.md', '# 文档\n');
    writeProjectFile(root, 'docs/keep.generated.md', '# 嵌套否定规则重新包含\n');
    writeProjectFile(root, 'docs/secret.md', '# 嵌套规则忽略\n');
    writeProjectFile(root, 'node_modules/pkg/readme.md', '# 依赖\n');
    writeProjectFile(root, 'dist/bundle.md', '# 构建产物\n');
    writeProjectFile(root, '.vec/config.json', '{}');
    writeProjectFile(root, 'src/main.ts', 'export const main = 1;\n');
    writeProjectFile(root, 'image.png', 'not text');

    const result = discoverFiles(root, [root], EXTS);
    assert.deepEqual(
      result.files.map((file) => file.relPath),
      ['docs/keep.generated.md', 'docs/keep.md', 'keep.md', 'src/main.ts'],
    );
    assert.deepEqual(result.scopeRules, [{ kind: 'all', rel: '' }]);
    // 文件元信息按真实 stat 填充
    for (const file of result.files) {
      assert.ok(file.absPath.startsWith(root));
      assert.ok(file.mtimeMs > 0);
      assert.ok(file.size >= 0);
    }

    // 显式指定被忽略/硬排除的文件同样不索引，但清理范围会记录该文件
    const ignoredFile = discoverFiles(root, [path.join(root, 'docs/secret.md')], EXTS);
    assert.deepEqual(ignoredFile.files, []);
    assert.deepEqual(ignoredFile.scopeRules, [{ kind: 'file', rel: 'docs/secret.md' }]);

    const excludedFile = discoverFiles(root, [path.join(root, 'node_modules/pkg/readme.md')], EXTS);
    assert.deepEqual(excludedFile.files, []);
    assert.deepEqual(excludedFile.scopeRules, [{ kind: 'file', rel: 'node_modules/pkg/readme.md' }]);

    // 嵌套否定规则允许显式索引被根规则忽略的文件
    const unignored = discoverFiles(root, [path.join(root, 'docs/keep.generated.md')], EXTS);
    assert.deepEqual(
      unignored.files.map((file) => file.relPath),
      ['docs/keep.generated.md'],
    );

    // 显式目录目标：只扫描该目录，并返回目录级清理范围
    const docsOnly = discoverFiles(root, [path.join(root, 'docs')], EXTS);
    assert.deepEqual(
      docsOnly.files.map((file) => file.relPath),
      ['docs/keep.generated.md', 'docs/keep.md'],
    );
    assert.deepEqual(docsOnly.scopeRules, [{ kind: 'dir', rel: 'docs' }]);
    assert.equal(isPathInScope('docs/a.md', docsOnly.scopeRules), true);
    assert.equal(isPathInScope('docs2/a.md', docsOnly.scopeRules), false);
    assert.equal(isPathInScope('keep.md', docsOnly.scopeRules), false);

    // 显式指定被子目录/父级规则忽略的目录：不返回文件，但保留清理范围
    const ignoredDir = discoverFiles(root, [path.join(root, 'ignored-dir')], EXTS);
    assert.deepEqual(ignoredDir.files, []);
    assert.deepEqual(ignoredDir.scopeRules, [{ kind: 'dir', rel: 'ignored-dir' }]);

    // 显式指定硬排除目录或 .vec 目录：不返回文件
    const excludedDir = discoverFiles(root, [path.join(root, 'node_modules')], EXTS);
    assert.deepEqual(excludedDir.files, []);
    const vecDir = discoverFiles(root, [path.join(root, '.vec')], EXTS);
    assert.deepEqual(vecDir.files, []);

    // 全项目 + 额外文件时范围为 all
    const mixed = discoverFiles(root, [root, path.join(root, 'docs')], EXTS);
    assert.deepEqual(mixed.scopeRules, [{ kind: 'all', rel: '' }]);
  } finally {
    removeDir(root);
  }
});

test('发现文件：不存在的路径与项目根之外的路径抛出中文错误', () => {
  const root = makeTempDir('mbvec-discovery-');
  const other = makeTempDir('mbvec-outside-');
  try {
    writeProjectFile(root, 'keep.md', '# 保留\n');
    writeProjectFile(other, 'other.md', '# 外部\n');

    assert.throws(() => discoverFiles(root, [path.join(root, 'missing.md')], EXTS), /路径不存在/);
    assert.throws(() => discoverFiles(root, [other], EXTS), /不在项目根目录内/);
    assert.throws(() => discoverFiles(root, [path.join(root, '..', path.basename(other))], EXTS), /不在项目根目录内/);
  } finally {
    removeDir(root);
    removeDir(other);
  }
});

test('发现文件：.gitignore 不可读时 fail-closed 中止发现，不把它当成没有规则', (t) => {
  if (isRootUser()) {
    t.skip('root 用户不受 chmod 000 限制');
    return;
  }
  const root = makeTempDir('mbvec-discovery-');
  const rootGitignore = path.join(root, '.gitignore');
  const nestedGitignore = path.join(root, 'docs', '.gitignore');
  try {
    writeProjectFile(root, '.gitignore', 'secret.md\n');
    writeProjectFile(root, 'secret.md', '# 秘密\n应被忽略。\n');
    writeProjectFile(root, 'keep.md', '# 保留\n');

    // 根 .gitignore 不可读：必须抛出中文错误，绝不能返回空规则继续扫描
    chmodSync(rootGitignore, 0o000);
    assert.throws(
      () => discoverFiles(root, [root], EXTS),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /无法读取忽略规则/);
        assert.match(error.message, /\.gitignore/);
        assert.match(error.message, /已中止扫描/);
        assert.match(error.message, /为避免把本应被忽略的文件加入索引/);
        return true;
      },
    );
    restoreMode(rootGitignore, 0o644);

    // 嵌套 .gitignore 不可读同样中止整个发现
    writeProjectFile(root, 'docs/keep.md', '# 文档\n');
    writeProjectFile(root, 'docs/secret.md', '# 文档秘密\n');
    writeProjectFile(root, 'docs/.gitignore', 'secret.md\n');
    chmodSync(nestedGitignore, 0o000);
    assert.throws(
      () => discoverFiles(root, [root], EXTS),
      /无法读取忽略规则.*docs\/\.gitignore.*已中止扫描/s,
    );
    assert.throws(
      () => discoverFiles(root, [path.join(root, 'docs')], EXTS),
      /无法读取忽略规则.*docs\/\.gitignore.*已中止扫描/s,
    );
  } finally {
    restoreMode(rootGitignore, 0o644);
    restoreMode(nestedGitignore, 0o644);
    removeDir(root);
  }
});

test('发现文件：不可读目录记录扫描错误并保护其范围，其余目录继续扫描', (t) => {
  if (isRootUser()) {
    t.skip('root 用户不受 chmod 000 限制');
    return;
  }
  const root = makeTempDir('mbvec-discovery-');
  const lockedDir = path.join(root, 'locked');
  try {
    writeProjectFile(root, 'keep.md', '# 保留\n');
    writeProjectFile(root, 'locked/a.md', '# 锁定甲\n');
    writeProjectFile(root, 'locked/b.md', '# 锁定乙\n');

    chmodSync(lockedDir, 0o000);
    let result;
    try {
      result = discoverFiles(root, [root], EXTS);
    } finally {
      restoreMode(lockedDir, 0o755);
    }

    assert.deepEqual(
      result.files.map((file) => file.relPath),
      ['keep.md'],
    );
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0]!, /无法读取目录 locked/);
    assert.match(result.errors[0]!, /EACCES/);
    // 保护范围覆盖整个不可读目录，清理阶段据此保留旧索引
    assert.deepEqual(result.protectedRules, [{ kind: 'dir', rel: 'locked' }]);
    assert.equal(isPathInScope('locked/a.md', result.protectedRules), true);
    assert.equal(isPathInScope('locked/b.md', result.protectedRules), true);
    assert.equal(isPathInScope('keep.md', result.protectedRules), false);
  } finally {
    restoreMode(lockedDir, 0o755);
    removeDir(root);
  }
});

test('发现文件：显式路径的真实位置越出项目根（符号链接祖先）时拒绝，根内符号链接别名也拒绝', () => {
  const root = makeTempDir('mbvec-discovery-');
  const outside = makeTempDir('mbvec-outside-');
  try {
    writeProjectFile(root, 'keep.md', '# 保留\n');
    writeProjectFile(root, 'docs/keep.md', '# 文档保留\n');
    writeProjectFile(outside, 'secret.md', '# 外部秘密\n不应被索引。\n');
    symlinkSync(outside, path.join(root, 'linkdir'));
    symlinkSync(path.join(root, 'docs'), path.join(root, 'alias'));

    // 常规全量扫描跳过项目内的符号链接条目
    const all = discoverFiles(root, [root], EXTS);
    assert.deepEqual(
      all.files.map((file) => file.relPath),
      ['docs/keep.md', 'keep.md'],
    );
    assert.deepEqual(all.errors, []);
    assert.deepEqual(all.protectedRules, []);

    // 显式目标是符号链接目录：拒绝
    assert.throws(
      () => discoverFiles(root, [path.join(root, 'linkdir')], EXTS),
      /不支持索引符号链接/,
    );
    // 显式穿过符号链接目录索引外部文件：解析真实路径后在根外，拒绝
    assert.throws(
      () => discoverFiles(root, [path.join(root, 'linkdir', 'secret.md')], EXTS),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /真实位置在项目根目录之外/);
        assert.match(error.message, /linkdir\/secret\.md/);
        assert.match(error.message, /已拒绝索引/);
        assert.match(error.message, /项目根真实路径/);
        return true;
      },
    );
    // 即使符号链接指向根内目录，也不允许经别名重复索引
    assert.throws(
      () => discoverFiles(root, [path.join(root, 'alias')], EXTS),
      /不支持索引符号链接/,
    );
    assert.throws(
      () => discoverFiles(root, [path.join(root, 'alias', 'keep.md')], EXTS),
      /不支持通过符号链接路径索引/,
    );
  } finally {
    removeDir(root);
    removeDir(outside);
  }
});
