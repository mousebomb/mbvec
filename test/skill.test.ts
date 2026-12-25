/**
 * 内置 agent 技能安装测试：自动检测、显式 agent、自定义目录、
 * 幂等（unchanged）/更新（updated）与 CLI 入口。
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AGENT_SKILL_DIRS,
  formatInstallResults,
  installSkill,
  resolveInstallTargets,
  resolveSkillSourceDir,
} from '../src/skill.ts';
import { makeTempDir, removeDir } from './helpers.ts';

const CLI_PATH = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const SOURCE_FILE = path.join(resolveSkillSourceDir(), 'SKILL.md');

function withTemp<T>(fn: (dir: string) => T): T {
  const dir = makeTempDir('mbvec-skill-');
  try {
    return fn(dir);
  } finally {
    removeDir(dir);
  }
}

test('resolveInstallTargets：auto 只选择本机已存在的 agent 技能目录', () => {
  withTemp((home) => {
    mkdirSync(path.join(home, AGENT_SKILL_DIRS.opencode!), { recursive: true });
    mkdirSync(path.join(home, AGENT_SKILL_DIRS.claude!), { recursive: true });
    const targets = resolveInstallTargets({ home });
    assert.deepEqual(
      targets.map((t) => t.agent).sort(),
      ['claude', 'opencode'],
    );
    const claude = targets.find((t) => t.agent === 'claude');
    assert.equal(claude?.skillsRoot, path.join(home, AGENT_SKILL_DIRS.claude!));
  });
});

test('installSkill：自动检测并安装，重复执行 unchanged，内容变化时 updated', () => {
  withTemp((home) => {
    const skillsRoot = path.join(home, AGENT_SKILL_DIRS.opencode!);
    mkdirSync(skillsRoot, { recursive: true });

    const first = installSkill({ home });
    assert.equal(first.length, 1);
    assert.equal(first[0]!.agent, 'opencode');
    assert.equal(first[0]!.action, 'installed');
    const installedFile = path.join(skillsRoot, 'mbvec', 'SKILL.md');
    assert.equal(first[0]!.skillFile, installedFile);
    assert.equal(readFileSync(installedFile, 'utf8'), readFileSync(SOURCE_FILE, 'utf8'));

    // 重复安装：内容一致，不改写
    const second = installSkill({ home });
    assert.equal(second[0]!.action, 'unchanged');
    assert.equal(formatInstallResults(second).includes('已是最新'), true);

    // 目标内容被改过：覆盖回内置版本并报告已更新
    writeFileSync(installedFile, 'local edit\n', 'utf8');
    const third = installSkill({ home });
    assert.equal(third[0]!.action, 'updated');
    assert.equal(readFileSync(installedFile, 'utf8'), readFileSync(SOURCE_FILE, 'utf8'));
  });
});

test('installSkill：显式指定 agent 时即使目录不存在也创建', () => {
  withTemp((home) => {
    const results = installSkill({ home, agents: ['codex', 'claude'] });
    assert.deepEqual(
      results.map((r) => r.agent).sort(),
      ['claude', 'codex'],
    );
    for (const result of results) {
      assert.equal(result.action, 'installed');
      assert.ok(existsSync(result.skillFile));
    }
  });
});

test('installSkill：--agent all 安装到全部受支持 agent；不支持的 agent 报错', () => {
  withTemp((home) => {
    const results = installSkill({ home, agents: ['all'] });
    assert.deepEqual(
      results.map((r) => r.agent).sort(),
      Object.keys(AGENT_SKILL_DIRS).sort(),
    );
    assert.throws(() => installSkill({ home, agents: ['unknown-agent'] }), /不支持的 agent/);
  });
});

test('installSkill：只给 --dir 时仅安装到自定义目录，不触发 auto', () => {
  withTemp((home) => {
    mkdirSync(path.join(home, AGENT_SKILL_DIRS.opencode!), { recursive: true });
    const customRoot = path.join(home, 'custom-skills');
    const results = installSkill({ home, dirs: [customRoot] });
    assert.equal(results.length, 1);
    assert.equal(results[0]!.agent, 'custom');
    assert.equal(results[0]!.skillFile, path.join(customRoot, 'mbvec', 'SKILL.md'));
    assert.ok(existsSync(results[0]!.skillFile));
    // 不应顺带安装到 opencode
    assert.equal(existsSync(path.join(home, AGENT_SKILL_DIRS.opencode!, 'mbvec')), false);
  });
});

test('installSkill：没有任何可用目标时给出明确中文错误', () => {
  withTemp((home) => {
    assert.throws(() => installSkill({ home }), /未检测到已存在的 agent 技能目录/);
  });
});

test('CLI install-skill：--dir --json 输出结构化结果；非法 --agent 返回用法错误', () => {
  withTemp((home) => {
    const customRoot = path.join(home, 'agent-skills');
    const dirResult = spawnSync(
      process.execPath,
      [CLI_PATH, 'install-skill', '--dir', customRoot, '--json'],
      { encoding: 'utf8', timeout: 15_000 },
    );
    assert.equal(dirResult.status, 0, dirResult.stderr);
    const parsed = JSON.parse(dirResult.stdout) as Array<{ agent: string; skillFile: string; action: string }>;
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]!.agent, 'custom');
    assert.equal(parsed[0]!.action, 'installed');
    assert.ok(existsSync(path.join(customRoot, 'mbvec', 'SKILL.md')));

    const bad = spawnSync(process.execPath, [CLI_PATH, 'install-skill', '--agent', 'nope'], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /不支持的 --agent/);
  });
});

test('CLI install-skill：--agent auto 使用 HOME 下的既有 agent 技能目录', () => {
  withTemp((home) => {
    mkdirSync(path.join(home, AGENT_SKILL_DIRS.agents!), { recursive: true });
    const result = spawnSync(process.execPath, [CLI_PATH, 'install-skill', '--agent', 'auto', '--json'], {
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...process.env, HOME: home },
    });
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout) as Array<{ agent: string; action: string }>;
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]!.agent, 'agents');
    assert.ok(existsSync(path.join(home, AGENT_SKILL_DIRS.agents!, 'mbvec', 'SKILL.md')));
  });
});
