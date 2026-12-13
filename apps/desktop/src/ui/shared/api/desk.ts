// 新界面拿数据的唯一入口：preload 挂在 window 上的接口（类型见 src/preload.ts、src/preload/*.ts 的 Window 声明）。
// 渲染进程拿不到老板控制密钥，本人确认由主进程完成；这里只转手，不加业务逻辑。
export const desk = {
  mail: () => window.rawdeskMail,
  owner: () => window.rawdeskOwner,
  work: () => window.rawdeskWork,
  intervention: () => window.rawdeskIntervention,
  originals: () => window.rawdeskOriginals,
  approval: () => window.rawdeskApproval,
  links: () => window.rawdeskLinks,
  files: () => window.rawdeskFiles,
  notify: () => window.rawdeskNotify,
  agents: () => window.rawdeskAgents,
  organization: () => window.rawdeskOrganization,
  harness: () => window.rawdeskHarness,
  collaboration: () => window.rawdeskCollaboration,
  devices: () => window.rawdeskDevices,
  runtime: () => window.rawdeskRuntime,
};

export type Desk = typeof desk;

/** 对话：引擎按条目给，preload 拆回信、逐封回执（MailSnapshot，类型来自 preload 的 Window 声明） */
export type MailSnapshot = Extract<Awaited<ReturnType<Window['rawdeskMail']['read']>>, { ok: true }>['value'];
