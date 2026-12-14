import type { AgentModelTable } from '@rawdesk/contracts/harness';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { desk } from './desk.js';

/** 哪家 Agent → 图标（类型来自 preload 挂在 window 上的声明） */
type AgentIcons = Awaited<ReturnType<Window['rawdeskAgents']['icons']>>;

// 本机装的 Agent App 的图标：整个窗口只读一次（主进程从 Claude.app、ChatGPT.app 里的 Codex 图标、Antigravity.app 里取）
let loading: Promise<AgentIcons> | undefined;
let loaded: AgentIcons | undefined;

const load = () =>
  (loading ??= (desk.agents()?.icons() ?? Promise.resolve({}))
    .catch(() => ({}))
    .then((icons) => (loaded = icons)));

/** 本机引擎能跑的 Agent 登录（哪家 Agent、配置目录、登录方式；不含密钥）。每次现读：用户可能刚在命令行里登录过 */
export type AgentLogin = Awaited<ReturnType<Window['rawdeskAgents']['logins']>>[number];

export function agentLogins(): Promise<AgentLogin[]> {
  return (desk.agents()?.logins() ?? Promise.resolve([])).catch(() => []);
}

/** 能连的 Agent 登录：挂上时读一次，again 变了再读（“未连接”卡里列能选的 Agent；登录完了重读） */
export function useAgentLogins(again?: unknown): AgentLogin[] | undefined {
  const [logins, setLogins] = useState<AgentLogin[]>();
  useEffect(() => {
    let live = true;
    void agentLogins().then((x) => live && setLogins(x));
    return () => {
      live = false;
    };
  }, [again]);
  return logins;
}

type LoginTarget = Parameters<Window['rawdeskAgents']['login']>[0];
type LoginOutcome = Awaited<ReturnType<Window['rawdeskAgents']['login']>>;

/** 当前窗口所在系统是否支持直接拉起终端跑 Agent 登录（macOS 桌面端支持，Windows/Linux 与浏览器预览不支持） */
export const canLogin = (): boolean => Boolean(desk.agents()?.canLogin?.());

/** 在“终端”里跑这家 Agent 自己的登录（引擎给出命令），跑完引擎重新扫描本机 Agent 后才返回 */
export function agentLogin(target: LoginTarget, driverId: string): Promise<LoginOutcome> {
  const api = desk.agents();
  if (!api?.login) return Promise.resolve({ ok: false, error: { code: 'PROTOCOL_UNSUPPORTED', retry: 'none', location: 'desktop.agents', correlationId: '' } });
  return api.login(target, driverId);
}

/** 模型菜单和权限菜单来自同一份 agents.list。组件挂载、切换岗位都不触发探测。 */
export type AgentModel = Awaited<ReturnType<Window['rawdeskAgents']['models']>>[number];

const emptyModels: AgentModel[] = [];
let currentModels: Map<string, AgentModel[]> | undefined;
const subscribers = new Set<() => void>();
const subscribeModels = (listener: () => void) => {
  subscribers.add(listener);
  return () => { subscribers.delete(listener); };
};

export function publishAgentModels(catalog: readonly { agent: { driverId: string }; models?: AgentModelTable }[]) {
  const next = new Map<string, AgentModel[]>();
  for (const { agent, models } of catalog) {
    if (models?.state !== 'listed' || models.stale || !models.models?.length) continue;
    next.set(agent.driverId, models.models.map(m => ({
      id: m.model, name: m.displayName || m.model, aliases: m.aliases ?? [],
      efforts: m.efforts ?? [], recommended: m.isDefault === true,
    })));
  }
  currentModels = next;
  for (const listener of subscribers) listener();
}

export function agentModels(driverId: string): AgentModel[] | undefined {
  return currentModels && (currentModels.get(driverId) ?? emptyModels);
}

/** 登录或重新查找后由工作台发布完整新目录，移除上个账号的型号。 */
export function useAgentModels(driverId: string | undefined): AgentModel[] | undefined {
  const read = () => driverId ? agentModels(driverId) : emptyModels;
  return useSyncExternalStore(subscribeModels, read, read);
}

/** 各家 Agent 的图标（data URL）；没装 App 的那家没有，用的地方退回通用图标 */
export function useAgentIcons(): AgentIcons {
  const [icons, setIcons] = useState<AgentIcons>(loaded ?? {});
  useEffect(() => {
    if (loaded) return;
    let live = true;
    void load().then((x) => live && setIcons(x));
    return () => {
      live = false;
    };
  }, []);
  return icons;
}
