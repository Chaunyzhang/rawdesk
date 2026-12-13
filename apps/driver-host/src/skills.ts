import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, resolve } from 'node:path';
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

// Only expose the built-in entry from the active snapshot. An empty override also
// masks a stale shell setting on resume if this installation lacks the built-in.
export function codexBatchSkillPath(roots: readonly string[] = [], paths: readonly string[] = []): string {
  for (const root of roots) {
    const directory = join(root, 'rawdesk-batch');
    const entry = join(directory, 'SKILL.md');
    if (!isAbsolute(root) || !paths.includes(entry)) continue;
    // A replaced directory can redirect a regular SKILL.md outside this snapshot.
    if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory() &&
        lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() &&
        lstatSync(entry, { throwIfNoEntry: false })?.isFile()) return entry;
  }
  return '';
}

interface StagedSkillFile {
  relPath: string;
  content: Buffer;
  executable: boolean;
}

interface PreparedSkill {
  dirName: string;
  entryRel: string;
  files: StagedSkillFile[];
}

function uniqueSkillDirectoryName(name: string, index: number, usedNames: Set<string>): string {
  const sanitized = name.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '');
  const base = !sanitized ? `skill-${index + 1}` : sanitized;
  let candidate = base;
  let suffix = 2;
  while (usedNames.has(candidate.toLowerCase())) {
    candidate = `${base}-${suffix}`;
    suffix++;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

function collectDirectoryFiles(dir: string, relPrefix: string, out: StagedSkillFile[]) {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = join(dir, entry.name);
    const rel = relPrefix ? posix.join(relPrefix, entry.name) : entry.name;
    let info;
    try { info = lstatSync(full); } catch { continue; }
    if (info.isSymbolicLink()) {
      // Never recurse into symlinked directories (prevents self/ancestor symlink cycles).
      try { info = statSync(full); } catch { continue; }
      if (info.isDirectory()) continue;
    }
    if (info.isDirectory()) collectDirectoryFiles(full, rel, out);
    else if (info.isFile()) out.push({ relPath: rel, content: readFileSync(full), executable: (info.mode & 0o111) !== 0 });
  }
}

function readRoleSkill(installedPath: string): { entryRel: string; files: StagedSkillFile[] } | undefined {
  let info;
  try { info = statSync(installedPath); } catch { return undefined; }
  if (info.isDirectory()) {
    const files: StagedSkillFile[] = [];
    collectDirectoryFiles(installedPath, '', files);
    const entryRel = files.some(file => file.relPath === 'SKILL.md') ? 'SKILL.md' : '';
    return { entryRel, files };
  }
  if (info.isFile()) {
    return {
      entryRel: 'SKILL.md',
      files: [{ relPath: 'SKILL.md', content: readFileSync(installedPath), executable: (info.mode & 0o111) !== 0 }],
    };
  }
  return undefined;
}

function prepareStagedSkills(skills?: readonly RoleSkillRef[] | undefined): PreparedSkill[] {
  const prepared: PreparedSkill[] = [];
  const usedNames = new Set<string>(['rawdesk-batch']);

  const batch = resolveBuiltInSkill('rawdesk-batch');
  if (batch) {
    prepared.push({
      dirName: 'rawdesk-batch',
      entryRel: 'SKILL.md',
      files: [{ relPath: 'SKILL.md', content: readFileSync(batch.filePath), executable: false }],
    });
  }

  const seen = new Set<string>();
  for (const [index, skill] of (skills ?? []).entries()) {
    const key = JSON.stringify([skill.packageId, skill.name, skill.installedPath]);
    if (seen.has(key)) continue;
    seen.add(key);
    const loaded = readRoleSkill(skill.installedPath);
    if (!loaded) continue;
    prepared.push({
      dirName: uniqueSkillDirectoryName(skill.name || skill.packageId, index, usedNames),
      ...loaded,
    });
  }
  return prepared;
}

function writePreparedSkills(skillsRoot: string, prepared: readonly PreparedSkill[]): string[] {
  mkdirSync(skillsRoot, { recursive: true });
  const skillPaths: string[] = [];
  for (const skill of prepared) {
    const skillDir = join(skillsRoot, skill.dirName);
    mkdirSync(skillDir, { recursive: true });
    for (const file of skill.files) {
      const dest = join(skillDir, ...file.relPath.split('/'));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, file.content, file.executable ? { mode: 0o755 } : undefined);
    }
    skillPaths.push(skill.entryRel ? join(skillDir, skill.entryRel) : skillDir);
  }
  return skillPaths;
}

function stagedSkillPaths(skillsRoot: string, prepared: readonly PreparedSkill[]): string[] {
  return prepared.map(skill => (skill.entryRel ? join(skillsRoot, skill.dirName, skill.entryRel) : join(skillsRoot, skill.dirName)));
}

function digestPreparedSkills(prepared: readonly PreparedSkill[]): string {
  const hash = createHash('sha256');
  for (const skill of prepared) {
    hash.update(skill.dirName).update('\0').update(skill.entryRel).update('\0');
    for (const file of skill.files) {
      hash.update(file.relPath).update('\0').update(file.executable ? '1' : '0').update('\0');
      hash.update(String(file.content.length)).update('\0').update(file.content).update('\0');
    }
  }
  return hash.digest('hex').slice(0, 24);
}

// Materialize built-in and role skills inside the per-tree runtime directory only
// (never in ~/.claude, ~/.codex, ~/.gemini, or the workspace directory).
export function stageTreeSkills(options: {
  treeDir: string;
  skills?: readonly RoleSkillRef[] | undefined;
  forClaude?: boolean | undefined;
}): StagedTreeSkills {
  const prepared = prepareStagedSkills(options.skills);
  const skillsRoot = join(options.treeDir, 'skills');
  rmSync(skillsRoot, { recursive: true, force: true });
  const skillPaths = writePreparedSkills(skillsRoot, prepared);

  let claudePluginDir: string | undefined;
  if (options.forClaude) {
    claudePluginDir = join(options.treeDir, 'claude-plugin');
    rmSync(claudePluginDir, { recursive: true, force: true });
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

/** Keep non-Claude skill snapshots shared per instance for standard `trees/<launchId>` checkpoints and self-contained for isolated single-dir fixtures. */
export function instanceSkillsRoot(checkpointPath: string): string {
  const treeDir = dirname(checkpointPath);
  const instanceRoot = resolve(treeDir, '..', '..');
  return basename(dirname(treeDir)) === 'trees' ? join(instanceRoot, 'staged-skills') : join(treeDir, 'staged-skills');
}

/** Materialize an immutable, content-addressed skill snapshot so identical skills share deterministic paths across trees. */
export function stageInstanceSkills(options: {
  rootDir: string;
  skills?: readonly RoleSkillRef[] | undefined;
}): StagedTreeSkills {
  const prepared = prepareStagedSkills(options.skills);
  const container = join(options.rootDir, digestPreparedSkills(prepared));
  const skillsRoot = join(container, 'skills');
  const readyMarker = join(container, '.ready');

  if (!existsSync(readyMarker)) {
    mkdirSync(options.rootDir, { recursive: true });
    const tempContainer = join(options.rootDir, `.tmp-${process.pid}-${randomUUID()}`);
    try {
      writePreparedSkills(join(tempContainer, 'skills'), prepared);
      writeFileSync(join(tempContainer, '.ready'), '');
      try {
        renameSync(tempContainer, container);
      } catch (error) {
        if (!existsSync(readyMarker)) throw error;
      }
    } finally {
      rmSync(tempContainer, { recursive: true, force: true });
    }
  }

  return { skillsRoot, skillPaths: stagedSkillPaths(skillsRoot, prepared) };
}
