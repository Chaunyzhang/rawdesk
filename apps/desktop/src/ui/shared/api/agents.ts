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
