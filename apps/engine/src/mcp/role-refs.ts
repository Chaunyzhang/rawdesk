import { createHash } from 'node:crypto';
import type { OrganizationSnapshot, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { sameWorld } from '@rawdesk/contracts/devices';
import type { SessionToken } from '@rawdesk/contracts/work';
import { invalid } from '@rawdesk/device-transport/tool-schema';

type Target = { to: string; toVersion: number };

// A convenience for the native session only. No prompt injection, extra roster
// queries, mutable array indexes, or fuzzy name matching. Never grant authority.
export function roleReferences() {
  const sessions = new Map<string, Map<string, Target | null>>();
  function present(result: unknown, session: SessionToken) {
    if (!result || typeof result !== 'object' || !('worlds' in result) || !Array.isArray(result.worlds)) return result;
    const snapshot = result as OrganizationSnapshot;
    const refs = new Map<string, Target | null>();
    const worlds = snapshot.worlds.map(world => {
      if (!world.world || !sameWorld(world.world, session.role) || !world.structure || !world.roles?.length) return world;
      const objects = new Map(world.structure.objects.filter(o => o.subject?.kind === 'role' && !o.archived)
        .map(o => [o.subject.id, o]));
      const names = new Set<string>(), duplicate = new Set<string>();
      for (const { displayName } of world.roles) {
        if (names.has(displayName)) duplicate.add(displayName);
        names.add(displayName);
      }
      const roles = world.roles.map(role => {
        const to = role.address.roleId, seat = objects.get(to);
        if (!seat || !sameWorld(role.address, session.role)) return role;
        const detail = duplicate.has(role.displayName) ? { orgId: seat.orgId, nodeId: seat.nodeId } : {};
        if (refs.size >= 256 || to === session.role.roleId || to.length < 16) return { ...role, ...detail };
        const toRef = createHash('sha256').update(JSON.stringify([session.tokenDigest, world.world.worldId, to, seat.version]))
          .digest('base64url').slice(0, 10);
        refs.set(toRef, refs.has(toRef) ? null : { to, toVersion: seat.version });
        return { ...role, ...detail, toRef };
      });
      return { ...world, roles };
    });
    sessions.delete(session.tokenDigest);
    if (refs.size) sessions.set(session.tokenDigest, refs);
    if (sessions.size > 128) sessions.delete(sessions.keys().next().value!);
    return refs.size ? { ...snapshot, worlds, view: 'summary', expand: 'tools_call(fullResult=true)' } : { ...snapshot, worlds };
  }
  function resolve(command: WireCommandEnvelope, session: SessionToken) {
    if (command.method !== 'assignments.delegate' || !Object.hasOwn(command.params, 'toRef')) return command;
    const { toRef, ...params } = command.params;
    const target = typeof toRef === 'string' && sessions.get(session.tokenDigest)?.get(toRef);
    if (!target || ['to', 'toVersion', 'baseRoleId'].some(key => Object.hasOwn(params, key)))
      throw invalid('/params/toRef', command.commandId, '用 organization_read 刷新本会话的岗位引用。toRef 不与 to、toVersion 或 baseRoleId 混用。');
    return { ...command, params: { ...params, ...target } };
  }
  return { present, resolve, forget: (key: string) => sessions.delete(key) };
}
