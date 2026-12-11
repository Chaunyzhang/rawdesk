import type { World } from './fixtures.js';
import type { Route } from './live.js';
import { levelOf } from './view.js';

/**
 * 侧栏在哪一层（老板 2026-12-06：首页 + 业务二级页）。模拟引擎和真引擎共用，两边的 go() 都先过这里：
 * 用任何方式打开一个人（侧栏、⌘K、找老板的事里的“去对话”、通知……），侧栏跟到他那一层（业务岗位 → 那个业务，临时 Worker 算派它的岗位所在业务，公司级 → 首页）。
 * 进业务打开的是业务页（Route.node，见 actions 的 enter），不再记“上次在这个业务里看的人”（老板 2026-12-08）。
 * 以后插件预设在业务下面加子节点时，层级会多一层（Route.level 换成节点 id 的路径）；现在引擎只有业务一种节点，先不做。
 */
/**
 * 侧栏进出业务时路由怎么变（actions.enter）：进业务 = 侧栏到这一层、主区开它的业务页（老板 2026-12-08：不再直接进 Leader 的对话）；
 * 返回首页 = 主区开着这个业务里的东西（业务页、业务里某个人的对话）就换成这个业务的业务页，侧栏首页上这一行选中，
 * 不会侧栏已经看不见 Leader、主区还开着 Leader 的对话；开着找老板的事、架构、统计就只换侧栏
 */
export function entering(route: Pick<Route, 'page' | 'level'>, level: string | undefined): Partial<Route> {
  if (level !== undefined) return { level, page: 'business', node: level, item: undefined };
  const inside = route.level !== undefined && (route.page === 'business' || route.page === 'chat');
  return inside ? { level: undefined, page: 'business', node: route.level } : { level: undefined };
}

export class Levels {
  /** 路由要变时过一遍：换了对话的人就让侧栏跟过去（这次自己给了 level 的除外） */
  follow(route: Route, change: Partial<Route>, w: Pick<World, 'organization' | 'workers'>): Route {
    const next = { ...route, ...change };
    if (change.roleId === undefined || next.page !== 'chat') return next;
    return 'level' in change ? next : { ...next, level: levelOf(w, next.roleId) };
  }
}
