import type { World } from './fixtures.js';
import type { Route } from './live.js';
import { levelOf, sidebarView } from './view.js';

/**
 * 侧栏在哪一层（老板 2026-12-06：首页 + 业务二级页）。模拟引擎和真引擎共用，两边的 go() 都先过这里：
 *   - 用任何方式打开一个人（侧栏、⌘K、找老板的事里的“去对话”、通知……），侧栏跟到他那一层（业务岗位 → 那个业务，临时 Worker 算派它的岗位所在业务，公司级 → 首页）；
 *   - 记下每个业务上次打开的人（只在内存里，不跨重启），进业务时打开他。
 * 以后插件预设在业务下面加子节点时，层级会多一层（Route.level 换成节点 id 的路径）；现在引擎只有业务一种节点，先不做。
 */
export class Levels {
  /** 业务 id → 上次在这个业务里打开的人 */
  private readonly last = new Map<string, string>();

  /** 路由要变时过一遍：换了对话的人就让侧栏跟过去（这次自己给了 level 的除外），并记下来 */
  follow(route: Route, change: Partial<Route>, w: Pick<World, 'organization' | 'workers'>): Route {
    const next = { ...route, ...change };
    if (change.roleId === undefined || next.page !== 'chat') return next;
    const level = levelOf(w, next.roleId);
    if (level !== undefined) this.last.set(level, next.roleId);
    return 'level' in change ? next : { ...next, level };
  }

  /** 进业务时打开谁：上次在这个业务里看的人（还在这个业务里的话），否则负责人（组里第一个岗位）；业务里没岗位是 undefined（主区不动） */
  entry(w: World, businessId: string): string | undefined {
    const group = sidebarView(w, businessId).businesses.find((b) => b.id === businessId);
    if (!group) return undefined;
    const last = this.last.get(businessId);
    return [...group.roles, ...group.workers].some((p) => p.id === last) ? last : group.roles[0]?.id;
  }
}
