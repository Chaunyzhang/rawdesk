import type { RoleAvatarRef, SkillRef, RoleSettings } from '@rawdesk/contracts/organization';

export const roleAvatarRef = (digest: RoleAvatarRef['digest']) => ({ domain: 'organization.avatarAsset', id: digest });

export function invalidUpfrontTools(upfrontTools: unknown): string | undefined {
  if (!Array.isArray(upfrontTools)) return 'Expected string array';
  const seen = new Set<string>();
  for (const item of upfrontTools) {
    if (typeof item !== 'string' || item.length === 0) return 'Tool names must be non-empty strings';
    if (seen.has(item)) return 'Duplicate tool name: ' + item;
    seen.add(item);
  }
}

// The caller supplies the installed-version and MCP list lookups. The organization never reads a Skill's files.
export function validateSettings(settings: RoleSettings, hasSkill: (skill: SkillRef) => boolean,
  hasMcpServer: (name: string) => boolean): string | undefined {
  const configurations = settings.configurations ?? [];
  const names = new Set(configurations.map(configuration => configuration.name));
  if (names.size !== configurations.length) return 'configurations';
  if (settings.selectedConfiguration !== undefined && !names.has(settings.selectedConfiguration)) return 'selectedConfiguration';
  if (settings.skills?.some(skill => !hasSkill(skill))) return 'skills';
  if (settings.upfrontTools !== undefined && invalidUpfrontTools(settings.upfrontTools)) return 'upfrontTools';
  if (settings.mcpServers?.some(name => !hasMcpServer(name))) return 'mcpServers';
}
