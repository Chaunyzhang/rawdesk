import { Bell, Blocks, FolderOpen, Gauge, Globe, History, KeyRound, Palette, Puzzle, Settings2, ShieldAlert, UserRound, Wrench, type LucideIcon } from 'lucide-react';
import type { CompanySection, SettingsSection } from '../features/desk/index.js';

// 设置、公司设置的分区表单独放：搜索（QuickJump）要列分区，不能为此把整个设置弹窗拉进首屏（PERF-2）

/** 设置类弹窗左栏的一个分区 */
export interface FrameSection<K extends string> {
  key: K;
  icon: LucideIcon;
  label: string;
}

/**
 * 设置（本机，⌘,）的分区。老板 2026-12-06 按主体分层：本机 → 公司 → 业务 → 岗位 → 临时 Worker，判断标准是“换一家公司还在不在”，
 * 还在的才放这里；公司、业务、岗位自己的配置在公司设置、业务设置、岗位设置三个弹窗。“界面”那一块只在登记了别的界面时出现。
 */
export const settingsSections: readonly FrameSection<SettingsSection>[] = [
  { key: 'general', icon: Settings2, label: '通用' },
  { key: 'appearance', icon: Palette, label: '外观' },
  { key: 'notifications', icon: Bell, label: '通知' },
  { key: 'agents', icon: UserRound, label: 'Agent 登录' },
  { key: 'templates', icon: Blocks, label: '模板' },
  { key: 'files', icon: FolderOpen, label: '文件访问' },
  { key: 'versions', icon: History, label: '版本' },
];

/**
 * 公司设置的分区（老板 2026-12-06 按主体分层：这家公司自己的配置，换一家公司就不在了）：
 * 基本（名称、默认目录）、用量（公司、业务、账号三种上限都在这里改）、审批规则、技能库、MCP 服务器、凭据（老板 2026-12-11 设置对照：世界级）、修改记录
 */
export const companySections: readonly FrameSection<CompanySection>[] = [
  { key: 'basics', icon: Globe, label: '基本' },
  { key: 'usage', icon: Gauge, label: '用量' },
  { key: 'rules', icon: ShieldAlert, label: '审批规则' },
  { key: 'skills', icon: Puzzle, label: '技能库' },
  { key: 'tools', icon: Wrench, label: 'MCP 服务器' },
  { key: 'credentials', icon: KeyRound, label: '凭据' },
  { key: 'history', icon: History, label: '修改记录' },
];

