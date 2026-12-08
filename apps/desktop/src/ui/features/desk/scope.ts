/**
 * 引擎里的归属（Chaunyzhang/rawdesk cd27a34 起）：世界级 { scope: 'world', worldId }，节点级 { scope: 'node', worldId, scopeId }。
 * 业务是一种节点（默认预设的 nodeKind = business）。数据层和页面照旧叫“公司 / 业务（businessId）”，只在接引擎的地方经这里换算。
 */
type Scoped = { scope?: string; scopeId?: string } | undefined;

/** 归属里的业务（节点）；世界级的是 undefined */
export const nodeOf = (s: Scoped): string | undefined => (s?.scope === 'node' ? s.scopeId : undefined);

export const worldScope = (worldId: string) => ({ scope: 'world' as const, worldId });

export const nodeScope = (worldId: string, scopeId: string) => ({ scope: 'node' as const, worldId, scopeId });

/** 没有业务就是世界级 */
export const scopeOf = (worldId: string, businessId?: string) => (businessId === undefined ? worldScope(worldId) : nodeScope(worldId, businessId));

/** 上下级边的关系名：默认预设从上级指向下级，叫 link（旧引擎叫 supervises） */
export const supervises = 'link';

/** 组织对象：页面叫公司（kind = company），引擎叫世界（world） */
export const engineSubject = <S extends { kind: string; id: string }>(s: S) => ({ kind: s.kind === 'company' ? ('world' as const) : (s.kind as Exclude<S['kind'], 'company'>), id: s.id });

/** 预算的范围：页面叫公司 / 业务，引擎叫世界 / 节点 */
export const ledgerKind = (kind: 'company' | 'business') => (kind === 'company' ? ('world' as const) : ('node' as const));
