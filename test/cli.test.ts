/**
 * CLI 集成测试（不访问真实 Ollama）：init/gitignore 幂等、向上查找工作区、
 * status --json、search 的未初始化/未建索引错误、参数校验、index 连接失败提示。
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { getDefaultConfig } from '../src/config.ts';
import { removeDir, makeTempDir, writeProjectFile } from './helpers.ts';

const CLI_PATH = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

/** root 用户不受 chmod 000 限制，相关权限用例在 root 下跳过。 */
function isRootUser(): boolean {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

function restoreMode(target: string, mode: number): void {
  try {
    chmodSync(target, mode);
  } catch {
    // 已移除时忽略
  }
}

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], cwd: string): CliResult {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

test('CLI init：创建配置与 .gitignore，重复执行幂等且不覆盖已有配置', () => {
  const root = makeTempDir('mbvec-cli-');
  try {
    const first = runCli(['init'], root);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /初始化完成/);
    const configFile = path.join(root, '.vec', 'config.json');
    const gitignoreFile = path.join(root, '.gitignore');
    assert.ok(existsSync(configFile));
    assert.deepEqual(JSON.parse(readFileSync(configFile, 'utf8')), getDefaultConfig());
    assert.equal(readFileSync(gitignoreFile, 'utf8'), '.vec/\n');

    // 修改配置后再次 init：不覆盖用户配置，也不重复追加 .gitignore
    const customText = `${JSON.stringify({ ...getDefaultConfig(), model: 'my-custom-model' }, null, 2)}\n`;
    writeFileSync(configFile, customText, 'utf8');
    const second = runCli(['init'], root);
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /已存在，保持不变/);
    assert.equal(readFileSync(configFile, 'utf8'), customText);
    assert.equal(readFileSync(gitignoreFile, 'utf8'), '.vec/\n');
  } finally {
    removeDir(root);
  }

  // 已有 .gitignore 且末尾没有换行：先补换行再追加 .vec/，重复 init 不再变化
  const root2 = makeTempDir('mbvec-cli-');
  try {
    const gitignoreFile = path.join(root2, '.gitignore');
    writeFileSync(gitignoreFile, 'node_modules\n*.log', 'utf8');
    const first = runCli(['init'], root2);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(readFileSync(gitignoreFile, 'utf8'), 'node_modules\n*.log\n.vec/\n');
    const second = runCli(['init'], root2);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(readFileSync(gitignoreFile, 'utf8'), 'node_modules\n*.log\n.vec/\n');
  } finally {
    removeDir(root2);
  }
});

test('CLI 在子目录向上复用父级工作区，status --json 输出完整状态', () => {
  const root = makeTempDir('mbvec-cli-');
  const subdir = path.join(root, 'packages', 'app');
  try {
    mkdirSync(subdir, { recursive: true });
    const rootInit = runCli(['init'], root);
    assert.equal(rootInit.status, 0, rootInit.stderr);

    // 在子目录 init：不创建嵌套 .vec 或子目录 .gitignore，而是复用父级工作区
    const subInit = runCli(['init'], subdir);
    assert.equal(subInit.status, 0, subInit.stderr);
    assert.equal(existsSync(path.join(subdir, '.vec')), false);
    assert.equal(existsSync(path.join(subdir, '.gitignore')), false);
    assert.ok(existsSync(path.join(root, '.vec', 'config.json')));
    assert.match(subInit.stdout, new RegExp(realpathSync(root).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

    // 子目录运行 status --json：定位到父级根，尚未建索引时字段合理
    const status = runCli(['status', '--json'], subdir);
    assert.equal(status.status, 0, status.stderr);
    const info = JSON.parse(status.stdout) as Record<string, unknown>;
    assert.equal(realpathSync(String(info.root)), realpathSync(root));
    assert.equal(realpathSync(String(info.vecDir)), realpathSync(path.join(root, '.vec')));
    assert.equal(info.dbExists, false);
    assert.equal(info.indexed, false);
    assert.equal(info.indexSizeBytes, 0);
    assert.equal(info.files, 0);
    assert.equal(info.chunks, 0);
    assert.equal(info.model, 'qwen3-embedding:0.6b');
    assert.equal(info.dimension, 1024);
    assert.equal(info.indexedModel, null);
    assert.equal(info.indexedDimension, null);
    assert.equal(info.compatible, true);
    assert.equal(info.configFingerprintMatched, null);
    const cfg = info.config as Record<string, unknown>;
    assert.equal(cfg.ollamaUrl, 'http://127.0.0.1:11434');
    assert.equal(cfg.batchSize, 16);
    assert.equal(cfg.timeoutMs, 120000);
    assert.equal(cfg.maxFileBytes, 1048576);
    assert.equal(cfg.maxChunkChars, 800);
    assert.equal(cfg.chunkOverlap, 80);
    assert.deepEqual(cfg.includeExts, getDefaultConfig().includeExts);

    // 人类可读 status 也包含必要信息
    const textStatus = runCli(['status'], subdir);
    assert.equal(textStatus.status, 0, textStatus.stderr);
    assert.match(textStatus.stdout, /项目根:/);
    assert.match(textStatus.stdout, /\.vec 目录:/);
    assert.match(textStatus.stdout, /索引大小:/);
    assert.match(textStatus.stdout, /文件数: 0/);
    assert.match(textStatus.stdout, /块数: 0/);
    assert.match(textStatus.stdout, /嵌入模型（当前配置）: qwen3-embedding:0\.6b/);
    assert.match(textStatus.stdout, /向量维度（当前配置）: 1024/);
    assert.match(textStatus.stdout, /索引状态: 尚未建立索引/);
  } finally {
    removeDir(root);
  }
});

test('CLI 参数与错误提示：--help/--version、未知命令、未初始化、未建索引', () => {
  const root = makeTempDir('mbvec-cli-');
  try {
    const version = runCli(['--version'], root);
    assert.equal(version.status, 0);
    assert.match(version.stdout, /^mbvec 0\.1\.0\s*$/);

    const help = runCli(['--help'], root);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /mbvec — 项目内本地语义检索 CLI/);
    assert.match(help.stdout, /mbvec index \[路径\.\.\.\]/);
    assert.match(help.stdout, /--top N/);
    assert.match(help.stdout, /--json/);

    const unknown = runCli(['nope'], root);
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /未知命令：nope/);

    // 未 init：search/status 均报错并提示 mbvec init，退出码非 0
    const searchBeforeInit = runCli(['search', '测试查询'], root);
    assert.equal(searchBeforeInit.status, 1);
    assert.match(searchBeforeInit.stderr, /未找到 \.vec/);
    assert.match(searchBeforeInit.stderr, /mbvec init/);
    const statusBeforeInit = runCli(['status'], root);
    assert.equal(statusBeforeInit.status, 1);
    assert.match(statusBeforeInit.stderr, /未找到 \.vec/);

    // 已 init 但未建索引：search 提示先运行 mbvec index，且不依赖 Ollama 是否在线
    assert.equal(runCli(['init'], root).status, 0);
    const searchNoIndex = runCli(['search', '测试查询'], root);
    assert.equal(searchNoIndex.status, 1);
    assert.match(searchNoIndex.stderr, /尚未建立索引/);
    assert.match(searchNoIndex.stderr, /mbvec index/);

    const badTop = runCli(['search', '测试', '--top'], root);
    assert.equal(badTop.status, 2);
    assert.match(badTop.stderr, /--top/);
    assert.match(badTop.stderr, /mbvec --help/);

    const badStatusArg = runCli(['status', '--wat'], root);
    assert.equal(badStatusArg.status, 2);
    assert.match(badStatusArg.stderr, /status 不支持的参数/);
  } finally {
    removeDir(root);
  }
});

test('CLI index：Ollama 不可达时重试一次、输出中文修复提示并返回非 0 退出码', () => {
  const root = makeTempDir('mbvec-cli-');
  try {
    assert.equal(runCli(['init'], root).status, 0);
    const configFile = path.join(root, '.vec', 'config.json');
    const cfg = JSON.parse(readFileSync(configFile, 'utf8')) as Record<string, unknown>;
    cfg.ollamaUrl = 'http://127.0.0.1:65534';
    cfg.timeoutMs = 3000;
    writeFileSync(configFile, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
    writeProjectFile(root, 'README.md', '# 示例\n这是一段用于索引失败的测试内容。\n');

    const result = runCli(['index'], root);
    assert.equal(result.status, 1, '索引失败应返回非 0 退出码');
    assert.match(result.stdout, /索引中止/);
    assert.match(result.stdout, /扫描文件数: 1/);
    assert.match(result.stdout, /变更文件数: 1/);
    assert.match(result.stdout, /失败数: 1 个文件/);
    assert.match(result.stderr, /准备重试 1 次/);
    assert.match(result.stderr, /无法连接 Ollama/);
    assert.match(result.stderr, /ollama serve/);
    assert.match(result.stderr, /ollamaUrl/);
    // 中止时不应留下已完成的文件记录或块
    const status = runCli(['status', '--json'], root);
    assert.equal(status.status, 0, status.stderr);
    const info = JSON.parse(status.stdout) as Record<string, unknown>;
    assert.equal(info.files, 0);
    assert.equal(info.chunks, 0);
    assert.equal(info.indexed, false, '首轮索引中止后不应视为已完成索引');
    assert.equal(info.configFingerprintMatched, null);
  } finally {
    removeDir(root);
  }
});

test('回归：CLI index 在根 .gitignore 不可读时退出码 1，给出中文错误且不创建索引库', (t) => {
  if (isRootUser()) {
    t.skip('root 用户不受 chmod 000 限制');
    return;
  }
  const root = makeTempDir('mbvec-cli-');
  const gitignorePath = path.join(root, '.gitignore');
  try {
    assert.equal(runCli(['init'], root).status, 0);
    writeProjectFile(root, 'secret.md', '# 秘密\n原本应被忽略的内容。\n');
    writeFileSync(gitignorePath, 'secret.md\n.vec/\n', 'utf8');
    chmodSync(gitignorePath, 0o000);

    const result = runCli(['index'], root);
    assert.equal(result.status, 1, '忽略规则不可读必须失败退出');
    assert.match(result.stderr, /错误：无法读取忽略规则/);
    assert.match(result.stderr, /\.gitignore/);
    assert.match(result.stderr, /已中止扫描/);
    assert.equal(existsSync(path.join(root, '.vec', 'index.db')), false, '发现阶段中止，不应创建索引库');
  } finally {
    restoreMode(gitignorePath, 0o644);
    removeDir(root);
  }
});

test('回归：CLI index 遇到不可读目录时退出码 1、输出扫描错误并保留旧索引范围', (t) => {
  if (isRootUser()) {
    t.skip('root 用户不受 chmod 000 限制');
    return;
  }
  const root = makeTempDir('mbvec-cli-');
  const lockedDir = path.join(root, 'locked');
  try {
    assert.equal(runCli(['init'], root).status, 0);
    writeProjectFile(root, 'locked/a.md', '# 锁定\n不应被清理的旧内容。\n');
    chmodSync(lockedDir, 0o000);

    const result = runCli(['index'], root);
    // 唯一文件位于不可读目录，不会触发任何 Ollama 调用；必须非 0 退出并明确报告扫描错误
    assert.equal(result.status, 1);
    assert.match(result.stdout, /索引未完全成功/);
    assert.match(result.stdout, /扫描错误数: 1/);
    assert.match(result.stdout, /相关范围已保留旧索引，不执行清理/);
    assert.match(result.stderr, /扫描错误：无法读取目录 locked/);
    assert.match(result.stderr, /EACCES|EPERM/);

    const status = runCli(['status', '--json'], root);
    assert.equal(status.status, 0, status.stderr);
    const info = JSON.parse(status.stdout) as Record<string, unknown>;
    assert.equal(info.indexed, false, '扫描不完整的首次索引不应视为已完成');
    assert.equal(info.files, 0);
    assert.equal(info.chunks, 0);
    assert.equal(info.configFingerprintMatched, null);
  } finally {
    restoreMode(lockedDir, 0o755);
    removeDir(root);
  }
});

test('回归：CLI index 的显式路径经符号链接指向项目根外时退出码 1，不创建索引库', () => {
  const root = makeTempDir('mbvec-cli-');
  const outside = makeTempDir('mbvec-outside-');
  try {
    assert.equal(runCli(['init'], root).status, 0);
    writeProjectFile(root, 'keep.md', '# 保留\n');
    writeProjectFile(outside, 'secret.md', '# 外部秘密\n不应被索引。\n');
    symlinkSync(outside, path.join(root, 'linkdir'));

    const viaLinkFile = runCli(['index', 'linkdir/secret.md'], root);
    assert.equal(viaLinkFile.status, 1);
    assert.match(viaLinkFile.stderr, /错误：路径的真实位置在项目根目录之外/);
    assert.match(viaLinkFile.stderr, /linkdir\/secret\.md/);
    assert.match(viaLinkFile.stderr, /已拒绝索引/);
    assert.equal(existsSync(path.join(root, '.vec', 'index.db')), false, '越界路径应在发现阶段中止');

    const viaLinkDir = runCli(['index', 'linkdir'], root);
    assert.equal(viaLinkDir.status, 1);
    assert.match(viaLinkDir.stderr, /不支持索引符号链接/);
    assert.equal(existsSync(path.join(root, '.vec', 'index.db')), false);
  } finally {
    removeDir(root);
    removeDir(outside);
  }
});
