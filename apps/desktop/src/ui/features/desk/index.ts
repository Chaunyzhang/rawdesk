// 数据层（接引擎、路由、数据换算）：界面只经这里拿数据和动作，不碰引擎本身。
// 所有界面共用这一份；界面代码、组件、样式各自一套，不放这里。
export { theDesk, deskActions, useDesk, chooseWorkspace, setupProps, type SetupProps, type Desk, type DeskState } from './desk.js';
export { ActionsContext, useActions, type Actions, type PickedFolder } from './actions.js';
export { LiveDesk, type Page, type InboxTab, type SettingsSection, type Route } from './live.js';
export { RealDesk, type Phase } from './real.js';
export * from './view.js';
export { autoMode } from './permission-modes.js';
export { closeReminder, openReminders, useOpenReminders, type OpenReminder } from './reminders.js';
export {
  amounts,
  buildSampleOrgCharts,
  emptyManage,
  emptyOrgPreviewWorld,
  layeredOrgPreviewWorld,
  samplePlugins,
  sampleTemplates,
  worlds,
  type AgentSeat,
  type AgentSource,
  type AmountName,
  type OrgChartData,
  type OrgChartRoleNode,
  type OrgShape,
  type PermissionMode,
  type TemplateHierarchyRule,
  type TemplateInfo,
  type TemplateNodeKindInfo,
  type TemplatePluginItem,
  type TemplateRoleKindInfo,
  type World,
} from './fixtures.js';
export { harnesses, harnessName, efforts, effortName, effortsOf, findModel, modelsOf } from './agents.js';
export { repeats, errorText, type DockPanel, type RoleSection, type BusinessSection, type BusinessTarget, type CompanySection, type EngineOp, type Repeat, type Notice, type Subject } from './ops.js';
export { filler } from './filler.js';
