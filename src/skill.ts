/**
 * 把内置的 mbvec agent 技能（skills/mbvec/SKILL.md）安装到本机各 agent 的全局技能目录。
 * 纯本地文件拷贝，不访问网络；重复执行幂等（内容相同时不改写）。
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 技能名，同时也是安装到技能根目录下的子目录名。 */
export const SKILL_NAME = 'mbvec';

/** 支持的 agent 名称及相对 HOME 的技能根目录。 */
export const AGENT_SKILL_DIRS: Readonly<Record<string, string>> = {
  opencode: '.config/opencode/skills',
  claude: '.claude/skills',
  codex: '.codex/skills',
  agents: '.agents/skills',
};

export type AgentName = keyof typeof AGENT_SKILL_DIRS;

export interface InstallTarget {
  /** 目标标识：agent 名、custom（--dir）或 relative（用于测试/显示）。 */
  agent: string;
  /** 技能根目录（SKILL.md 会放到 <root>/mbvec/SKILL.md）。 */
  skillsRoot: string;
}

export interface InstallResult extends InstallTarget {
  skillFile: string;
  action: 'installed' | 'updated' | 'unchanged';
}

export interface InstallOptions {
  /** 指定 agent 列表；为空时使用 auto 检测。 */
  agents?: string[];
  /** 额外的自定义技能根目录（--dir）；只给 --dir 时仅安装到这些目录。 */
  dirs?: string[];
  /** 默认当前用户 HOME，可注入用于测试。 */
  home?: string;
  /** 技能源目录，默认取包内的 skills/mbvec。 */
  sourceDir?: string;
}

/** 包内自带的技能源目录（skills/mbvec）。 */
export function resolveSkillSourceDir(): string {
  return fileURLToPath(new URL('../skills/mbvec', import.meta.url));
}

/** 判断 agent 名是否受支持。 */
export function isSupportedAgent(name: string): name is AgentName {
  return Object.prototype.hasOwnProperty.call(AGENT_SKILL_DIRS, name);
}

/**
 * 解析要安装到的技能根目录列表。
 * - 默认（未指定 agents/dirs）：auto 检测本机已存在的 agent 技能目录；
 * - agents 含 "all"：全部受支持 agent；含 "auto"：检测已存在的；
 * - 显式指定的 agent 即使目录不存在也会被创建。
 */
export function resolveInstallTargets(options: InstallOptions = {}): InstallTarget[] {
  const home = options.home ?? os.homedir();
  const requested = options.agents ?? [];
  const dirs = options.dirs ?? [];
  const targets: InstallTarget[] = [];
  const seen = new Set<string>();

  const add = (agent: string, skillsRoot: string): void => {
    const resolved = path.resolve(skillsRoot);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    targets.push({ agent, skillsRoot: resolved });
  };

  // 既未指定 agent 也未指定自定义目录时等价于 auto
  const useAuto = requested.length === 0 && dirs.length === 0;

  const agentSet = new Set<string>();
  if (requested.includes('all')) {
    for (const name of Object.keys(AGENT_SKILL_DIRS)) agentSet.add(name);
  }
  for (const name of requested) {
    if (name === 'all' || name === 'auto') continue;
    if (!isSupportedAgent(name)) {
      throw new Error(`不支持的 agent：${name}（支持：${Object.keys(AGENT_SKILL_DIRS).join('、')}、all、auto）`);
    }
    agentSet.add(name);
  }
  for (const name of agentSet) {
    add(name, path.join(home, AGENT_SKILL_DIRS[name]!));
  }

  const wantAuto = requested.includes('auto') || useAuto;
  if (wantAuto) {
    for (const [name, rel] of Object.entries(AGENT_SKILL_DIRS)) {
      const root = path.join(home, rel);
      if (!seen.has(path.resolve(root)) && existsSync(root)) {
        add(name, root);
      }
    }
  }

  for (const dir of dirs) {
    if (!dir.trim()) throw new Error('--dir 不能为空');
    add('custom', dir);
  }

  return targets;
}

/** 把内置技能安装到目标技能根目录，返回每个目标的安装结果。 */
export function installSkill(options: InstallOptions = {}): InstallResult[] {
  const sourceDir = options.sourceDir ?? resolveSkillSourceDir();
  const sourceFile = path.join(sourceDir, 'SKILL.md');
  if (!existsSync(sourceFile)) {
    throw new Error(`找不到内置技能文件：${sourceFile}`);
  }
  const sourceContent = readFileSync(sourceFile, 'utf8');

  const targets = resolveInstallTargets(options);
  if (targets.length === 0) {
    throw new Error(
      '未检测到已存在的 agent 技能目录（opencode/claude/codex/agents）。请用 --agent opencode 显式指定，或用 --dir <技能根目录> 指定自定义位置。',
    );
  }

  return targets.map((target) => {
    const skillDir = path.join(target.skillsRoot, SKILL_NAME);
    const skillFile = path.join(skillDir, 'SKILL.md');
    let action: InstallResult['action'] = 'installed';
    if (existsSync(skillFile)) {
      const existing = readFileSync(skillFile, 'utf8');
      action = existing === sourceContent ? 'unchanged' : 'updated';
    }
    if (action !== 'unchanged') {
      mkdirSync(skillDir, { recursive: true });
      copyFileSync(sourceFile, skillFile);
    }
    return { ...target, skillFile, action };
  });
}

/** 面向终端的中文结果格式化。 */
export function formatInstallResults(results: InstallResult[]): string {
  const lines = ['mbvec 技能安装结果：'];
  for (const result of results) {
    const label =
      result.action === 'installed' ? '新安装' : result.action === 'updated' ? '已更新' : '已是最新';
    lines.push(`  ${result.agent}: ${result.skillFile}（${label}）`);
  }
  lines.push('在 agent 中使用 mbvec 技能即可触发；修改技能后可重新运行安装命令。');
  return lines.join('\n');
}
