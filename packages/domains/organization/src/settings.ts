import type { RoleAvatarRef, SkillRef, RoleSettings } from '@rawdesk/contracts/organization';

export const roleAvatarRef = (digest: RoleAvatarRef['digest']) => ({ domain: 'organization.avatarAsset', id: digest });

// The caller supplies the installed-version lookup. The organization never reads a Skill's files.
export function validateSettings(settings: RoleSettings, hasSkill: (skill: SkillRef) => boolean): string | undefined {
  const configurations = settings.configurations ?? [];
  const names = new Set(configurations.map(configuration => configuration.name));
  if (names.size !== configurations.length) return 'configurations';
  if (settings.selectedConfiguration !== undefined && !names.has(settings.selectedConfiguration)) return 'selectedConfiguration';
  if (settings.skills?.some(skill => !hasSkill(skill))) return 'skills';
}

export function presetSettings(role: Record<string, unknown>): RoleSettings | undefined {
  const prompt = [role.contextHint, role.escalationHint].filter(value => typeof value === 'string' && value).join('\n');
  return prompt ? { prompt } : undefined;
}
