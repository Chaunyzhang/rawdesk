import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveBuiltInSkill } from '@rawdesk/process-platform/managed-cli';

export interface RoleSkillRef {
  name: string;
  packageId: string;
  installedPath: string;
}

export interface StagedTreeSkills {
  skillsRoot: string;
  skillPaths: string[];
  claudePluginDir?: string;
}

function safeSkillDirectoryName(name: string, index: number): string {
  const sanitized = name.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!sanitized || sanitized === '.' || sanitized === '..' || sanitized === 'rawdesk-batch') {
    return `skill-${index + 1}`;
  }
  return sanitized;
}

function copyRoleSkill(installedPath: string, destinationDir: string): string | undefined {
  let info;
  try { info = statSync(installedPath); } catch { return undefined; }
  if (info.isDirectory()) {
    cpSync(installedPath, destinationDir, { recursive: true });
    const entry = join(destinationDir, 'SKILL.md');
    return existsSync(entry) ? entry : destinationDir;
  }
  if (info.isFile()) {
    mkdirSync(destinationDir, { recursive: true });
    const entry = join(destinationDir, 'SKILL.md');
    writeFileSync(entry, readFileSync(installedPath));
    return entry;
  }
  return undefined;
}

// Materialize built-in and role skills inside the per-tree runtime directory only
// (never in ~/.claude, ~/.codex, ~/.gemini, or the workspace directory).
export function stageTreeSkills(options: {
  treeDir: string;
  skills?: readonly RoleSkillRef[] | undefined;
  forClaude?: boolean | undefined;
}): StagedTreeSkills {
  const skillsRoot = join(options.treeDir, 'skills');
  mkdirSync(skillsRoot, { recursive: true });
  const skillPaths: string[] = [];

  const batch = resolveBuiltInSkill('rawdesk-batch');
  if (batch) {
    const batchDir = join(skillsRoot, 'rawdesk-batch');
    mkdirSync(batchDir, { recursive: true });
    const batchFile = join(batchDir, 'SKILL.md');
    writeFileSync(batchFile, readFileSync(batch.filePath));
    skillPaths.push(batchFile);
  }

  for (const [index, skill] of (options.skills ?? []).entries()) {
    const targetDir = join(skillsRoot, safeSkillDirectoryName(skill.name || skill.packageId, index));
    const copied = copyRoleSkill(skill.installedPath, targetDir);
    skillPaths.push(copied ?? skill.installedPath);
  }

  let claudePluginDir: string | undefined;
  if (options.forClaude) {
    claudePluginDir = join(options.treeDir, 'claude-plugin');
    const manifestDir = join(claudePluginDir, '.claude-plugin');
    mkdirSync(manifestDir, { recursive: true });
    writeFileSync(join(manifestDir, 'plugin.json'), JSON.stringify({
      name: 'rawdesk',
      description: 'RawDesk built-in and role skills',
      version: '1.0.0',
    }, null, 2) + '\n');
    cpSync(skillsRoot, join(claudePluginDir, 'skills'), { recursive: true });
  }

  return { skillsRoot, skillPaths, ...(claudePluginDir && { claudePluginDir }) };
}
