// 数据层（接引擎、路由、数据换算）：界面只经这里拿数据和动作，不碰引擎本身。
// 所有界面共用这一份；界面代码、组件、样式各自一套，不放这里。
export { theDesk, deskActions, useDesk, useChatView, chooseWorkspace, setupProps, type SetupProps, type Desk, type DeskState } from './desk.js';
export { closeEffect } from './worker-impact.js';
export { ActionsContext, useActions, useWorkerClosePreview, type Actions, type PickedFolder } from './actions.js';
export type { Page, InboxTab, SettingsSection, Route } from './route.js';
export { RealDesk, type Phase } from './real.js';
export * from './view.js';
export { autoMode } from './permission-modes.js';
export { closeReminder, openReminders, useOpenReminders, type OpenReminder } from './reminders.js';
export type { ChatWorld, Sending, OrgShape, AgentSeat, PermissionMode, AgentSource, World, TemplateNodeKindInfo, TemplateRoleKindInfo, TemplateHierarchyRule, TemplateInfo, OrgChartRoleNode, OrgChartData, TemplatePluginItem, ManageData, AccountSettings } from './state.js';
export { harnesses, harnessName, efforts, effortName, effortsOf, findModel, modelsOf } from './agents.js';
export { repeats, errorText, type DockPanel, type RoleSection, type BusinessSection, type BusinessTarget, type CompanySection, type EngineOp, type Repeat, type Notice, type Subject } from './ops.js';

// Only imported by the browser preview. The desktop build checks that these modules are absent.
export { installPreviewDesk } from './desk.js';
export { LiveDesk } from './live.js';
export {
  amounts, buildSampleOrgCharts, emptyManage, emptyOrgPreviewWorld, layeredOrgPreviewWorld,
  samplePlugins, sampleTemplates, worlds, type AmountName,
} from './fixtures.js';
export { filler } from './filler.js';
