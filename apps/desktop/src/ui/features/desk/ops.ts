import type { CommandError, WorkspaceRef } from '@rawdesk/contracts/base';
import type { IrreversibleRule } from '@rawdesk/contracts/approval';
import type { RoleSettings, WorkspaceRoots } from '@rawdesk/contracts/organization';

/** 右边停靠栏开着哪一个：派单与交货、岗位概况 */
export type DockPanel = 'assignment' | 'role';

/** 岗位设置弹窗的分区（Spec §3 岗位设置弹窗） */
export type RoleSection = 'basics' | 'agent' | 'folders' | 'instructions' | 'skills' | 'wakes' | 'history';

/** 业务设置弹窗的分区（Spec §3 业务设置弹窗） */
export type BusinessSection = 'basics' | 'folders' | 'grants';

/** 开着哪个业务的业务设置、哪个分区 */
export interface BusinessTarget {
  id: string;
  section: BusinessSection;
}

/** 一个组织对象（岗位、业务、公司） */
export interface Subject {
  kind: 'company' | 'node' | 'role';
  id: string;
}

/**
 * 老板在界面上对引擎做的一件事（老板 2026-12-05：“引擎支持的能力都要有界面可以操作”）。
 * 页面只说做什么，真引擎（real.ts）翻成接口调用，模拟引擎（live.ts）只出一条提示。
 */
export type EngineOp =
  // 岗位设置
  | { kind: 'role.basics'; roleId: string; displayName: string; responsibility: string }
  /** 换上级：supervisorId 空 = 没有上级 */
  | { kind: 'role.supervisor'; roleId: string; supervisorId?: string }
  | { kind: 'role.defaultRoot'; roleId: string; root: WorkspaceRef }
  | { kind: 'role.settings'; roleId: string; settings: RoleSettings }
  /** 只换正在用的那套配置的模型或思考强度（输入框旁的模型按钮）；effort 空 = 跟 Agent 默认 */
  | { kind: 'role.model'; roleId: string; model?: string; effort?: string }
  | { kind: 'role.pause' | 'role.resume' | 'role.reset' | 'worker.close'; roleId: string }
  | { kind: 'role.bind'; roleId: string; accountRef: string; driverId: string; model?: string }
  /** 换到公司直属（businessId 空）或某个业务 */
  | { kind: 'role.scope'; roleId: string; businessId?: string }
  | { kind: 'role.tags'; roleId: string; tags: string[] }
  /** 换个账号接手：带着上下文（carry）或从头开始（clear） */
  | { kind: 'role.replace'; roleId: string; accountRef: string; driverId: string; model?: string; mode: 'carry' | 'clear' }
  | { kind: 'role.stopSubagent'; roleId: string; subagentId: string }
  | { kind: 'wake.add'; roleId: string; localTime: string; repeat: Repeat; prompt: string }
  | { kind: 'wake.edit'; roleId: string; ruleId: string; localTime: string; repeat: Repeat; prompt: string; active: boolean }
  | { kind: 'wake.remove'; roleId: string; ruleId: string }
  /** 循环：一轮做完自己接着来一轮 */
  | { kind: 'loop.add'; roleId: string; prompt: string }
  | { kind: 'loop.set'; roleId: string; loopId: string; active: boolean }
  | { kind: 'loop.remove'; roleId: string; loopId: string }
  | { kind: 'skill.update'; roleId: string; packageId: string; rootId: string; relativePath: string }
  | { kind: 'skill.export'; roleId: string; packageId: string; version: string; rootId: string; relativePath: string }
  | { kind: 'revision.restore'; subject: Subject; version: number; what: 'object' | 'settings' }
  | { kind: 'skill.install'; roleId: string; rootId: string; relativePath: string }
  // 设置
  | { kind: 'account.register'; driverId: string; configRef: string; authMode: 'subscription' | 'apiKey' }
  | { kind: 'notifications'; enabled: boolean; sound: boolean }
  | { kind: 'company.rename'; name: string }
  | { kind: 'company.office'; office: WorkspaceRef }
  | { kind: 'runtime.rollback' }
  | { kind: 'folder.add' }
  | { kind: 'rules.set'; rules: IrreversibleRule[] }
  // 业务设置
  | { kind: 'business.rename'; businessId: string; name: string }
  | { kind: 'business.roots'; businessId: string; roots: WorkspaceRoots }
  | { kind: 'grant.set'; businessId: string; credentialRef: string; granted: boolean }
  // 派单（老板以派单那个岗位的名义做）
  | { kind: 'assignment.withdraw'; assignmentId: string; reason: string }
  | { kind: 'assignment.transfer'; assignmentId: string; toRoleId: string; reason: string }
  | { kind: 'assignment.rework'; assignmentId: string; body: string }
  // 找老板的事
  | { kind: 'item.answer'; itemId: string; option?: string; body?: string }
  // 用量
  /** 钱的上限是百万分之一货币单位；账号窗口是万分比 */
  | { kind: 'limit.set'; scope: { kind: 'business' | 'company'; scopeId: string } | { kind: 'accountWindow'; scopeId: string; windowId: string }; limit: number }
  // 架构
  | { kind: 'org.addBusiness'; name: string }
  | { kind: 'org.addRole'; businessId?: string; name: string; responsibility: string; supervisorId?: string }
  | { kind: 'org.archive'; subject: Subject }
  | { kind: 'worker.spawn'; parentRoleId: string; displayName: string; presetRoleKey: string };

/** 定时的重复方式（参考 ChatGPT、Claude 定时任务的选项） */
export type Repeat = 'once' | 'daily' | 'weekdays' | 'weekly' | 'monthly';

export const repeats: readonly { value: Repeat; label: string; rule?: string }[] = [
  { value: 'once', label: '只一次' },
  { value: 'daily', label: '每天', rule: 'FREQ=DAILY' },
  { value: 'weekdays', label: '工作日', rule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR' },
  { value: 'weekly', label: '每周', rule: 'FREQ=WEEKLY' },
  { value: 'monthly', label: '每月', rule: 'FREQ=MONTHLY' },
];

/** 一次操作的结果提示（提示条） */
export interface Notice {
  tone: 'ok' | 'error';
  text: string;
}

const codes: Record<string, string> = {
  HOST_OFFLINE: '引擎不在线，等它起来再试',
  ACCOUNT_LOGIN_REQUIRED: '账号要重新登录',
  PROTOCOL_UNSUPPORTED: '界面和引擎版本对不上',
  WRITE_CONFLICT: '别处刚改过，界面刷新后再改一次',
  EFFECT_UNKNOWN: '不确定成没成，过一会儿看结果',
  INSTANCE_MISMATCH: '不是这台机器上的实例',
  INVALID_ARGUMENT: '填的内容引擎不收',
  ACCESS_DENIED: '没有权限',
  EXTERNAL_UNAVAILABLE: '外部服务暂时用不了',
  NOT_FOUND: '找不到这个对象',
};

/** 引擎错误翻成一句人话；本人确认模块缺失单独说（开发版没有，Chaunyzhang/rawdesk#7） */
export function errorText(error: CommandError | undefined): string {
  if (!error) return '没成功';
  const reason = (error as { reason?: string }).reason;
  if (reason === 'MODULE_NOT_FOUND') return '这个窗口没有本人确认模块（开发版），要打包版才能确认';
  if (error.location === 'desktop.owner-enroll') return '本人确认没过';
  if (error.location === 'params.source') return '找不到技能包：路径不对，或那个文件夹里没有 SKILL.md';
  const text = codes[error.code];
  return text ? `${text}（${error.location}）` : `没成功（${error.code}）`;
}
