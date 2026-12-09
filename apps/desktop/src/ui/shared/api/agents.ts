import { useEffect, useState } from 'react';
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

/**
 * 某家 Agent 现在能选的模型：问 Agent 本身（Claude Code 握手时报的那张表），id 是精确型号（别名换成它指向的型号），
 * name 是 Agent 自己的叫法（“Opus 5.5”），efforts 是这个模型能选的思考强度。主进程缓存十分钟；问不到是空表（用的地方改成手填）
 */
export type AgentModel = Awaited<ReturnType<Window['rawdeskAgents']['models']>>[number];

const knownModels = new Map<string, AgentModel[]>();

export function agentModels(driverId: string): Promise<AgentModel[]> {
  return (desk.agents()?.models(driverId) ?? Promise.resolve([]))
    .catch(() => [])
    .then((models) => {
      knownModels.set(driverId, models);
      return models;
    });
}

/** 这家 Agent 能选的模型；还在读是 undefined。读过的直接给（卡片、输入框、岗位设置用同一份）；again 变了再问一次（刚登录完） */
export function useAgentModels(driverId: string | undefined, again?: unknown): AgentModel[] | undefined {
  const [read, setRead] = useState<{ driverId: string; models: AgentModel[] }>();
  useEffect(() => {
    if (!driverId) return;
    let live = true;
    void agentModels(driverId).then((models) => live && setRead({ driverId, models }));
    return () => {
      live = false;
    };
  }, [driverId, again]);
  if (!driverId) return [];
  return read?.driverId === driverId ? read.models : knownModels.get(driverId);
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
