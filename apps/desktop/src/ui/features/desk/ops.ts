import type { CommandError, WorkspaceRef } from '@rawdesk/contracts/base';
import type { IrreversibleRule } from '@rawdesk/contracts/approval';
import type { RoleSettings, ToolServer, WorkspaceRoots } from '@rawdesk/contracts/organization';
import { cleanHint } from '../../../shared/hint.js';

/** 右边停靠栏开着哪一个：派单与交货、岗位概况 */
export type DockPanel = 'assignment' | 'role';

/** 岗位设置弹窗的分区（Spec §3 岗位设置弹窗） */
export type RoleSection = 'basics' | 'agent' | 'folders' | 'instructions' | 'skills' | 'tools' | 'wakes' | 'history';

/**
 * 设置按主体分层（老板 2026-12-06）：本机 → 公司 → 业务 → 岗位 → 临时 Worker。判断标准是“换一家公司还在不在”：还在的是本机设置（SettingsSection），
 * 不在的是那个主体自己的配置；下层没设的沿用上一层，界面写明从哪一层沿用来的。同一时间只开一层（见 desk.ts）。
 */
/** 公司设置弹窗的分区：基本（名称、默认目录）、用量（公司、业务、账号三种上限都在这里改）、审批规则、技能库、工具（MCP）、凭据、修改记录 */
export type CompanySection = 'basics' | 'usage' | 'rules' | 'skills' | 'tools' | 'credentials' | 'history';

/** 业务设置弹窗的分区（Spec §3 业务设置弹窗）：业务规则引擎改好前只读（Chaunyzhang/rawdesk#20） */
export type BusinessSection = 'basics' | 'folders' | 'grants' | 'rules' | 'history';

/** 开着哪个业务的业务设置、哪个分区 */
export interface BusinessTarget {
  id: string;
  section: BusinessSection;
}

/** 一个组织对象（岗位、节点、组织、世界） */
export interface Subject {
  kind: 'company' | 'org' | 'node' | 'role';
  id: string;
}

/**
 * 老板在界面上对引擎做的一件事（老板 2026-12-05：“引擎支持的能力都要有界面可以操作”）。
 * 页面只说做什么，真引擎（real.ts）翻成接口调用，模拟引擎（live.ts）只出一条提示。
 */
export type EngineOp =
  | { kind: 'agents.retry' }
  // 岗位设置
  | { kind: 'role.basics'; roleId: string; displayName: string; responsibility: string }
  /** 换上级：supervisorId 空 = 没有上级 */
  | { kind: 'role.supervisor'; roleId: string; supervisorId?: string }
  | { kind: 'role.defaultRoot'; roleId: string; root: WorkspaceRef }
  /** 换岗位头像：带图片（png/jpeg/webp，256 KB 以内）的 base64；不带就是移除，回到 Agent 图标 */
  | { kind: 'role.avatar'; roleId: string; bytesBase64?: string }
  | { kind: 'role.settings'; roleId: string; settings: RoleSettings }
  /** 只换模型或思考强度（输入框旁的模型按钮）；Agent、登录、权限模式照旧。effort 空 = 跟 Agent 默认 */
  | { kind: 'role.model'; roleId: string; model?: string; effort?: string }
  | { kind: 'role.pause' | 'role.resume' | 'role.reset' | 'worker.close'; roleId: string }
  /**
   * 岗位设置里选 Agent（occupancy.selectAgent）：哪家、哪个登录、模型、思考强度、权限模式一次交齐。
   * loginRef 空 = 这家 Agent 的默认登录；model、effort 空 = 跟 Agent 默认；permissionMode 空 = 不选（Agent 照它原来的设置跑）
   */
  | { kind: 'role.agent'; handoff?: 'carry' | 'summary'; roleId: string; driverId: string; loginRef?: string; model?: string; effort?: string; permissionMode?: string }
  /** 只换 Agent 自己的权限模式；mode 空 = 不选。Agent、登录、模型、思考强度照旧 */
  | { kind: 'role.permission'; roleId: string; mode: string }
  /**
   * 没连上 Agent 的岗位就地连上（对话里的“未连接”卡）：用本机这家 Agent 的登录（shared/api 的 agentLogins），
   * 引擎登记成账号、绑给岗位，模型和思考强度一起选上；effort 空 = 跟 Agent 默认
   */
  | { kind: 'role.connect'; handoff?: 'carry' | 'summary'; roleId: string; driverId: string; model: string; effort?: string }
  /** 本机这家 Agent 没登录：在“终端”里跑它自己的登录（引擎给出命令），跑完引擎重新扫描；roleId 是从哪个对话点的（记“正在登录”） */
  | { kind: 'agent.login'; roleId: string; driverId: string }
  /** 悄悄让引擎重新扫描本机 Agent（不出提示）：“未连接”卡显示没登录时用，老板可能在别处登录过了；扫完 chat.scans 加一，页面重读本机 Agent */
  | { kind: 'agent.rescan'; roleId: string }
  /** 换到公司直属（businessId 空）或某个业务 */
  | { kind: 'role.scope'; roleId: string; businessId?: string }
  | { kind: 'role.tags'; roleId: string; tags: string[] }
  /** 换个账号接手：带着上下文（carry）或只交接摘要（summary） */
  | { kind: 'role.replace'; roleId: string; accountRef: string; driverId: string; model?: string; mode: 'carry' | 'summary' }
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
  /** agents.configureAccounts：自动换账号开关、保存 / 切换 / 删除 agy 账号（引擎 #73） */
  | { kind: 'accounts.configure'; params: { action: 'automatic'; enabled: boolean } | { action: 'saveAgy' } | { action: 'selectAgy' | 'deleteAgy'; id: string } }
  | { kind: 'notifications'; enabled: boolean; sound: boolean }
  /** 设置 › 通用：Agent 干活时不让电脑睡（power.configure，默认关） */
  | { kind: 'power.keepAwake'; enabled: boolean }
  /** 设置 › 通用：本机名称（devices.rename，普通设置，不用本人确认） */
  | { kind: 'device.rename'; name: string }
  /** 公司设置 › 工具：登记或修改一个 MCP 服务器（mcp.setServer）；名字相同就是修改 */
  | { kind: 'mcp.set'; server: ToolServer }
  | { kind: 'mcp.remove'; name: string }
  /** 公司设置 › 凭据：登记或换值（value），删除（credential.remove）；都要老板本人确认，值只进这台电脑的钥匙串 */
  | { kind: 'credential.save'; credentialRef: string; value: string }
  | { kind: 'credential.remove'; credentialRef: string }
  | { kind: 'company.rename'; name: string }
  | { kind: 'company.office'; office: WorkspaceRef }
  | { kind: 'runtime.rollback' }
  | { kind: 'folder.add' }
  | { kind: 'rules.set'; rules: IrreversibleRule[] }
  // 节点设置
  | { kind: 'business.rename'; businessId: string; name: string }
  | { kind: 'business.roots'; businessId: string; roots: WorkspaceRoots }
  /** 节点规则（NodeSettings.rules）：该节点里的岗位在轮里都读它 */
  | { kind: 'business.rules'; businessId: string; rules: string }
  | { kind: 'grant.set'; businessId: string; credentialRef: string; granted: boolean }
  // 派单（老板以派单那个岗位的名义做）
  | { kind: 'assignment.withdraw'; assignmentId: string; reason: string }
  | { kind: 'assignment.transfer'; assignmentId: string; toRoleId: string; reason: string }
  | { kind: 'assignment.rework'; assignmentId: string; body: string }
  // 找老板的事
  | { kind: 'item.skip'; itemId: string }
  | { kind: 'item.answer'; itemId: string; option?: string; body?: string }
  // 用量
  /** 钱的上限是百万分之一货币单位；账号窗口是万分比 */
  | { kind: 'limit.set'; scope: { kind: 'business' | 'company'; scopeId: string } | { kind: 'accountWindow'; scopeId: string; windowId: string }; limit: number }
  // 组织与插件模板
  | { kind: 'org.create'; templateId: string; name: string }
  | { kind: 'org.addNode'; orgId: string; nodeKind: string; name: string; parentNodeId?: string; kindLabel?: string }
  | { kind: 'org.addTemplateRole'; orgId: string; roleKind: string; nodeId?: string; name?: string; roleKindLabel?: string }
  | { kind: 'org.addRole'; orgId?: string; nodeId?: string; name: string; responsibility: string; supervisorId?: string }
  | { kind: 'org.archive'; subject: Subject }
  | { kind: 'worker.spawn'; parentRoleId: string; displayName: string; baseRoleId: string }
  | { kind: 'plugin.install'; path: string }
  | { kind: 'plugin.uninstall'; id: string }
  | { kind: 'plugin.restore'; id: string };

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
  HOST_OFFLINE: '引擎未连接，请稍后重试',
  ACCOUNT_LOGIN_REQUIRED: 'Agent 需重新登录',
  PROTOCOL_UNSUPPORTED: '界面与引擎版本不匹配',
  WRITE_CONFLICT: '内容已在别处更改，请刷新后重试',
  EFFECT_UNKNOWN: '结果未知，请稍后查看',
  INSTANCE_MISMATCH: '实例不属于本机',
  INVALID_ARGUMENT: '输入内容无效',
  ACCESS_DENIED: '无权限',
  EXTERNAL_UNAVAILABLE: '外部服务暂不可用',
  NOT_FOUND: '对象不存在',
  PEER_IDENTITY_MISMATCH: '对方设备身份不符',
  CONSTRAINT_REJECTED: '操作被组织约束拒绝',
  CONSTRAINT_UNAVAILABLE: '组织约束检查不可用，操作未执行',
};

/** 引擎错误翻成一句人话；本人确认模块缺失单独说（开发版没有，Chaunyzhang/rawdesk#7）；约束拒绝与插件报错直接展示插件给出的原因 */
export function errorText(error: CommandError | undefined, hint?: string): string {
  if (!error) return cleanHint(hint) ?? '操作失败';
  const reason = (error as { reason?: string }).reason;
  if (reason === 'MODULE_NOT_FOUND') return '开发版不支持本人确认，请使用打包版';
  if (error.location === 'handoff.targetCapacity' || error.location === 'handoff.summary.capacityUnknown')
    return '未能确认目标模型的上下文容量，尚未切换。请刷新模型列表或选择其他模型，原会话已保留。';
  if (error.location === 'desktop.owner-enroll') return '本人确认未通过';
  if (error.location === 'desktop.agents' && error.code === 'PROTOCOL_UNSUPPORTED') {
    const { command, platform } = error as { command?: string; platform?: NodeJS.Platform };
    if (platform === 'win32') {
      return command
        ? `当前系统暂不支持从窗口拉起终端登录，请在 PowerShell 里运行：${command}`
        : '当前系统暂不支持从窗口拉起终端登录，请在 PowerShell 里手动运行 Agent 登录命令';
    }
    return command
      ? `当前系统暂不支持从窗口拉起终端登录，请在终端里运行：${command}`
      : '当前系统暂不支持从窗口拉起终端登录，请在终端里手动运行 Agent 登录命令';
  }
  const detail = cleanHint(hint ?? (error as { hint?: string }).hint);
  if (detail && (error.code === 'CONSTRAINT_REJECTED' || error.code === 'CONSTRAINT_UNAVAILABLE')) return detail;
  if (error.location === 'params.source') return '未找到技能包：路径错误或缺少 SKILL.md';
  if (detail) return detail;
  const text = codes[error.code];
  return text ? `${text}（${error.location}）` : `操作失败（${error.code}）`;
}
