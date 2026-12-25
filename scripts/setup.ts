#!/usr/bin/env node
/**
 * mbvec 一键安装脚本：
 *   1. 检查 Node.js 版本（需要 >= 24）
 *   2. 在仓库目录执行 npm link，把 mbvec 命令注册到全局
 *   3. 调用 `mbvec install-skill` 把内置技能安装到本机 agent 技能目录
 *
 * 用法（在 mbvec 仓库目录）：
 *   npm run setup
 *   npm run setup -- --agent opencode
 *   npm run setup -- --agent opencode --agent claude
 *   npm run setup -- --dir ~/.config/opencode/skills
 *   npm run setup -- --skip-link --agent opencode   # 只装技能，不执行 npm link
 */

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const cliPath = path.join(packageRoot, 'src', 'cli.ts');

const args = process.argv.slice(2);
const skipLink = args.includes('--skip-link');
const forwardArgs = args.filter((arg) => arg !== '--skip-link');

function fail(message: string): never {
  console.error(`安装失败：${message}`);
  process.exit(1);
}

const nodeMajor = Number(process.versions.node.split('.')[0]);
if (!Number.isFinite(nodeMajor) || nodeMajor < 24) {
  fail(`需要 Node.js >= 24，当前版本为 ${process.versions.node}`);
}

if (!skipLink) {
  console.log('步骤 1/2：执行 npm link（注册全局命令 mbvec）...');
  const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const linkResult = spawnSync(npmCommand, ['link'], {
    cwd: packageRoot,
    stdio: 'inherit',
  });
  if (linkResult.error) {
    fail(`无法执行 npm link：${linkResult.error.message}`);
  }
  if (linkResult.status !== 0) {
    fail(
      'npm link 失败。可检查 npm 全局 bin 目录是否在 PATH 中，或先手动执行 npm link 再运行 npm run setup -- --skip-link。',
    );
  }
} else {
  console.log('步骤 1/2：跳过 npm link（--skip-link）');
}

console.log(`步骤 2/2：安装内置技能到 agent 全局技能目录${forwardArgs.length > 0 ? `（参数：${forwardArgs.join(' ')}）` : ''}...`);
const installResult = spawnSync(process.execPath, [cliPath, 'install-skill', ...forwardArgs], {
  cwd: packageRoot,
  stdio: 'inherit',
});
if (installResult.error) {
  fail(`无法执行 install-skill：${installResult.error.message}`);
}
if (installResult.status !== 0) {
  process.exit(installResult.status ?? 1);
}
console.log('安装完成。');
