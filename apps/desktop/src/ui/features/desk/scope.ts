/**
 * 引擎里的归属：世界级 { scope: 'world', worldId }，节点级 { scope: 'node', worldId, scopeId }。
 */
type Scoped = { scope?: string; scopeId?: string } | undefined;

/** 归属里的节点 ID；世界级的是 undefined */
export const nodeOf = (s: Scoped): string | undefined => (s?.scope === 'node' ? s.scopeId : undefined);

export const worldScope = (worldId: string) => ({ scope: 'world' as const, worldId });

export const nodeScope = (worldId: string, scopeId: string) => ({ scope: 'node' as const, worldId, scopeId });

/** 没有节点就是世界级 */
export const scopeOf = (worldId: string, nodeId?: string) => (nodeId === undefined ? worldScope(worldId) : nodeScope(worldId, nodeId));

/** 默认链接种类名 */
export const supervises = 'link';

/** 组织对象：页面叫 company，引擎叫 world；org / node / role 原样传递 */
export const engineSubject = <S extends { kind: string; id: string }>(s: S) => ({
  kind: s.kind === 'company' ? ('world' as const) : (s.kind as Exclude<S['kind'], 'company'>),
  id: s.id,
});

/** 预算的范围：页面叫 company / business(node)，引擎叫 world / node */
export const ledgerKind = (kind: 'company' | 'business') => (kind === 'company' ? ('world' as const) : ('node' as const));
